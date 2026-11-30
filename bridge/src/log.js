// JSON lines on stdout (journald keeps them). Never pass passwords, tokens or message content;
// usernames and IPs are fine, they are what an operator needs to answer "why can't I sign in".
const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

let threshold = LEVELS.info;

export function setLogLevel(level) {
  threshold = LEVELS[level] ?? LEVELS.info;
}

function write(level, event, fields) {
  if (LEVELS[level] > threshold) return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, event, ...fields });
  if (level === 'error' || level === 'warn') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

export const log = {
  error: (event, fields = {}) => write('error', event, fields),
  warn: (event, fields = {}) => write('warn', event, fields),
  info: (event, fields = {}) => write('info', event, fields),
  debug: (event, fields = {}) => write('debug', event, fields),
};

export function errorText(e) {
  return e instanceof Error ? e.message : String(e);
}
