'use strict';

/**
 * Minimal, dependency-free `.env` loader.
 *
 * `server.js` and `worker.js` call `loadEnvFile()` before `loadConfig()`. The
 * loader is deliberately conservative: it only fills variables that are not
 * already present in `process.env`, so values supplied by tests, the shell, or
 * Node's own `--env-file` flag are never overwritten. Calling it repeatedly is
 * safe and idempotent.
 */

const fs = require('node:fs');
const path = require('node:path');

/** Absolute path to the project root (the directory that contains `src/`). */
const projectRoot = path.resolve(__dirname, '..');

/** Absolute path of the `.env` file read by `loadEnvFile()`. */
const envFilePath = path.join(projectRoot, '.env');

/**
 * Expand the escape sequences understood inside double-quoted `.env` values.
 *
 * @param {string} text Raw text between the double quotes.
 * @returns {string}
 */
function unescapeDoubleQuoted(text) {
  return text.replace(/\\(.)/g, (whole, ch) => {
    switch (ch) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case '\\':
        return '\\';
      case '"':
        return '"';
      case "'":
        return "'";
      case '$':
        return '$';
      case '0':
        return '\0';
      default:
        // Unknown escapes are kept verbatim (minus the backslash) rather than
        // dropped, which is friendlier for Windows paths and regex values.
        return ch;
    }
  });
}

/**
 * Parse the contents of a `.env` file into a plain key/value map.
 *
 * Supported syntax:
 *   - `KEY=value`
 *   - `export KEY=value`
 *   - `#` full-line comments and blank lines
 *   - single-quoted (literal) and double-quoted (escaped) values
 *   - inline comments introduced by whitespace followed by `#` for unquoted values
 *
 * Keys that are not valid environment identifiers are skipped rather than
 * throwing, so a stray line in a hand-edited `.env` cannot take the server down.
 *
 * @param {string} text Raw file contents.
 * @returns {Record<string, string>} Parsed key/value pairs in file order.
 */
function parseEnvText(text) {
  const result = Object.create(null);
  const source = String(text == null ? '' : text).replace(/^\uFEFF/, '');
  const lines = source.split(/\r\n|\n|\r/);

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    if (/^export\s+/i.test(line)) line = line.replace(/^export\s+/i, '').trim();

    const eq = line.indexOf('=');
    if (eq <= 0) continue;

    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"')) {
      // Double-quoted value: find the closing unescaped quote. If it is missing
      // we keep the remainder as-is instead of discarding the line.
      let out = '';
      let closed = false;
      for (let j = 1; j < value.length; j += 1) {
        const ch = value[j];
        if (ch === '\\' && j + 1 < value.length) {
          out += unescapeDoubleQuoted('\\' + value[j + 1]);
          j += 1;
          continue;
        }
        if (ch === '"') {
          closed = true;
          break;
        }
        out += ch;
      }
      value = closed ? out : unescapeDoubleQuoted(value.slice(1));
    } else if (value.startsWith("'")) {
      // Single-quoted value: everything up to the next single quote is literal.
      const end = value.indexOf("'", 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      // Unquoted value: a `#` at the start or preceded by whitespace starts a
      // comment. `#` inside a token (for example a URL fragment) is preserved.
      if (value.startsWith('#')) {
        value = '';
      } else {
        const commentAt = value.search(/\s+#/);
        if (commentAt !== -1) value = value.slice(0, commentAt);
        value = value.trim();
      }
    }

    result[key] = value;
  }

  return result;
}

/**
 * Read `<projectRoot>/.env` (when present) and apply any variable that is not
 * already set in `process.env`. Existing values — including empty strings and
 * values injected by the test runner — always win.
 *
 * @returns {{ filePath: string, exists: boolean, loaded: string[] }}
 *   `loaded` lists the keys that were actually written to `process.env` by this
 *   call; it is empty on subsequent calls (idempotency) and when every key was
 *   already provided by the environment.
 */
function loadEnvFile() {
  let text;
  try {
    text = fs.readFileSync(envFilePath, 'utf8');
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { filePath: envFilePath, exists: false, loaded: [] };
    }
    throw err;
  }

  const parsed = parseEnvText(text);
  const loaded = [];
  for (const key of Object.keys(parsed)) {
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
      process.env[key] = parsed[key];
      loaded.push(key);
    }
  }

  return { filePath: envFilePath, exists: true, loaded };
}

module.exports = {
  projectRoot,
  envFilePath,
  parseEnvText,
  loadEnvFile,
};
