// The certificate for imap.<domain> and smtp.<domain>. certbot renews it every ~60 days and its
// deploy hook copies it into place and sends SIGHUP; the files are also watched, so a renewal
// is picked up either way. A broken new pair is ignored and the old one stays in use.
import { readFileSync, watchFile, unwatchFile } from 'node:fs';
import { createSecureContext } from 'node:tls';
import { log, errorText } from './log.js';

export class TlsManager {
  constructor(certPath, keyPath) {
    this.certPath = certPath;
    this.keyPath = keyPath;
    this.listeners = [];
    this.options = this.read();
  }

  read() {
    const options = { cert: readFileSync(this.certPath), key: readFileSync(this.keyPath) };
    createSecureContext(options); // throws if the pair is unusable
    return options;
  }

  onReload(fn) {
    this.listeners.push(fn);
  }

  reload(reason) {
    let options;
    try {
      options = this.read();
    } catch (e) {
      log.error('tls.reload_failed', { reason, error: errorText(e) });
      return;
    }
    this.options = options;
    for (const fn of this.listeners) fn(options);
    log.info('tls.reloaded', { reason });
  }

  watch() {
    let pending = null;
    const changed = () => {
      // The hook writes key and certificate one after the other; wait for both.
      clearTimeout(pending);
      pending = setTimeout(() => this.reload('file changed'), 2000);
    };
    for (const path of [this.certPath, this.keyPath]) watchFile(path, { interval: 60_000 }, changed);
  }

  unwatch() {
    for (const path of [this.certPath, this.keyPath]) unwatchFile(path);
  }
}
