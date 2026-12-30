'use strict';

/**
 * ffmpegService (Electron main process).
 *
 * Normalizes provider-generated videos into a predictable playback format:
 * H.264 MP4, fixed 32 fps, trimmed or frame-held to the requested duration
 * (3-20 seconds), with AAC audio at 128 kbps.
 *
 * BITRATE BUDGET:
 *   The total bitrate is derived from a target file size:
 *       totalKbps = (targetBytes / durationSeconds) * 8 / 1000
 *   The default budget is ~3MB per 5 seconds (600,000 bytes/second), i.e.
 *   ~4.8 Mbps total, split as ~4600k video + 128k audio. The video stream
 *   gets totalKbps - 128k, with a floor so degenerate budgets still yield a
 *   watchable file.
 *
 * Public API:
 *   normalizeVideo(inputPath, outputDir, options)
 *       -> Promise<string>  (absolute path of the normalized MP4)
 *
 *   options: {
 *     durationSeconds?: number,  // 3-20, default 5
 *     targetBytes?: number       // size budget in bytes, default ~3MB/5s
 *   }
 *
 * The ffmpeg binary comes from the ffmpeg-static package; a broken install
 * surfaces as a readable error instead of a mysterious spawn failure.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

/** Output frame rate (fps) — fixed by spec. */
const FPS = 32;

/** Audio bitrate (kbps). */
const AUDIO_KBPS = 128;

const MIN_DURATION_SECONDS = 3;
const MAX_DURATION_SECONDS = 20;
const DEFAULT_DURATION_SECONDS = 5;

/** Default size budget: ~3MB per 5 seconds (600,000 bytes/second). */
const DEFAULT_TARGET_BYTES_PER_SECOND = 600000;

/** Video bitrate floor (kbps) so tiny budgets still produce a usable file. */
const MIN_VIDEO_KBPS = 100;

/** Longest single encode before ffmpeg is killed and the job fails. */
const ENCODE_TIMEOUT_MS = 5 * 60 * 1000;

/** How much of ffmpeg's stderr to retain for failure messages. */
const STDERR_TAIL_CHARS = 4000;

/**
 * Resolve the ffmpeg-static binary path. Required lazily so a broken
 * ffmpeg-static install only surfaces when normalization is attempted.
 * @returns {string} absolute path to the bundled ffmpeg binary
 * @throws {Error} when the binary is missing
 */
function resolveFfmpegPath() {
  // ffmpeg-static exports the absolute path of its bundled ffmpeg binary.
  const ffmpegPath = require('ffmpeg-static');
  if (typeof ffmpegPath !== 'string' || ffmpegPath.length === 0) {
    throw new Error(
      'ffmpeg-static did not provide a binary path; reinstall dependencies (npm install)'
    );
  }
  if (!fs.existsSync(ffmpegPath)) {
    throw new Error(
      `ffmpeg binary not found at ${ffmpegPath}; reinstall dependencies (npm install)`
    );
  }
  return ffmpegPath;
}

/**
 * Clamp a requested duration into the supported 3-20 second window.
 * Non-numeric / out-of-range input falls back to the nearest valid value.
 * @param {*} value
 * @returns {number}
 */
function clampDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return DEFAULT_DURATION_SECONDS;
  }
  return Math.min(MAX_DURATION_SECONDS, Math.max(MIN_DURATION_SECONDS, Math.round(n)));
}

/**
 * Video bitrate for the requested size budget:
 *   videoKbps = (targetBytes / durationSeconds) * 8 / 1000 - AUDIO_KBPS
 * e.g. the default budget (600,000 B/s) over 5s -> 4800k total -> 4672k video.
 * @param {number} targetBytes desired total file size in bytes
 * @param {number} durationSeconds clip duration in seconds
 * @returns {number} video bitrate in kbps (never below MIN_VIDEO_KBPS)
 */
function computeVideoKbps(targetBytes, durationSeconds) {
  const totalKbps = ((targetBytes / durationSeconds) * 8) / 1000;
  return Math.max(MIN_VIDEO_KBPS, Math.round(totalKbps - AUDIO_KBPS));
}

/**
 * Build a unique output path inside outputDir, creating the directory when
 * missing. The input basename is preserved so finished files are recognizable.
 * @param {string} outputDir
 * @param {string} inputPath
 * @returns {string} absolute MP4 path that does not exist yet
 */
function buildOutputPath(outputDir, inputPath) {
  fs.mkdirSync(outputDir, { recursive: true });
  const base =
    path.basename(inputPath, path.extname(inputPath)).replace(/[^\w.-]+/g, '_') || 'video';
  const unique = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  return path.join(outputDir, `${base}-normalized-${unique}.mp4`);
}

/**
 * Run ffmpeg and resolve when the output is written; reject with a readable
 * message (including a stderr tail) on any failure.
 * @param {string[]} args full argument list, excluding the binary itself
 * @returns {Promise<void>}
 */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const ffmpegPath = resolveFfmpegPath();
    const child = spawn(ffmpegPath, args, { windowsHide: true });

    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`ffmpeg timed out after ${ENCODE_TIMEOUT_MS / 1000}s`));
    }, ENCODE_TIMEOUT_MS);

    child.stderr.on('data', (chunk) => {
      // Keep only the tail; ffmpeg can be very chatty on long encodes.
      stderr = `${stderr}${chunk}`.slice(-STDERR_TAIL_CHARS);
    });

    child.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(new Error(`could not start ffmpeg (${ffmpegPath}): ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const tail = stderr
        .trim()
        .split('\n')
        .slice(-8)
        .join('\n');
      reject(new Error(`ffmpeg exited with code ${code}:\n${tail || 'no stderr output'}`));
    });
  });
}

/**
 * Normalize a provider video into the app's playback format.
 *
 * The clip is re-encoded to H.264 MP4 at a fixed 32 fps. Sources longer than
 * the requested duration are trimmed with `-t`; sources shorter have their
 * last frame cloned (tpad) until `-t` cuts at exactly durationSeconds, so the
 * output is always exactly that long.
 *
 * @param {string} inputPath local path of the downloaded source video
 * @param {string} outputDir directory for the normalized MP4 (created if missing)
 * @param {{durationSeconds?: number, targetBytes?: number}} [options]
 * @returns {Promise<string>} absolute path of the normalized MP4
 * @throws {TypeError} on invalid arguments
 * @throws {Error} when the input is unreadable or ffmpeg fails
 */
async function normalizeVideo(inputPath, outputDir, options) {
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    throw new TypeError('normalizeVideo expects a non-empty inputPath string');
  }
  if (typeof outputDir !== 'string' || outputDir.trim().length === 0) {
    throw new TypeError('normalizeVideo expects a non-empty outputDir string');
  }
  const opts = options && typeof options === 'object' ? options : {};

  let inputStat = null;
  try {
    inputStat = await fs.promises.stat(inputPath);
  } catch (err) {
    throw new Error(`input video not readable at ${inputPath}: ${err.message}`);
  }
  if (!inputStat.isFile() || inputStat.size === 0) {
    throw new Error(`input video is empty or not a regular file: ${inputPath}`);
  }

  const durationSeconds = clampDuration(opts.durationSeconds);
  const requestedBytes = Number(opts.targetBytes);
  const targetBytes =
    Number.isFinite(requestedBytes) && requestedBytes > 0
      ? requestedBytes
      : DEFAULT_TARGET_BYTES_PER_SECOND * DEFAULT_DURATION_SECONDS;
  const videoKbps = computeVideoKbps(targetBytes, durationSeconds);
  const outputPath = buildOutputPath(outputDir, inputPath);

  const args = [
    '-y',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    // Video always; audio only when the source actually has a stream.
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    // Fixed frame rate; force even dimensions (libx264/yuv420p requirement);
    // clone the last frame so short sources reach the requested duration,
    // then hard-trim to exactly durationSeconds.
    '-vf',
    `fps=${FPS},scale=trunc(iw/2)*2:trunc(ih/2)*2,tpad=stop_mode=clone:stop_duration=${MAX_DURATION_SECONDS}`,
    '-t',
    String(durationSeconds),
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-b:v',
    `${videoKbps}k`,
    '-maxrate',
    `${videoKbps}k`,
    '-bufsize',
    `${videoKbps * 2}k`,
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    `${AUDIO_KBPS}k`,
    '-movflags',
    '+faststart',
    outputPath
  ];

  await runFfmpeg(args);

  const outStat = await fs.promises.stat(outputPath).catch(() => null);
  if (!outStat || outStat.size === 0) {
    throw new Error(`ffmpeg reported success but produced no output at ${outputPath}`);
  }

  console.info(
    `[ffmpegService] normalized ${path.basename(inputPath)} -> ${path.basename(outputPath)} ` +
      `(${durationSeconds}s @ ${FPS}fps, ${videoKbps}k video / ${AUDIO_KBPS}k audio)`
  );

  return outputPath;
}

module.exports = { normalizeVideo };
