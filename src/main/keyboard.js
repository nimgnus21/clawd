// 打字检测：数你敲了几下键盘（只在 Windows 上；钩子在 keyboard-hook.js 的小助手进程里）
//
// 隐私：只有“按了一下”这个信号进到这里——没有按了哪个键、没有打了什么字。
// 用途：Clawd 跟着你一起敲；“你正在打字”时提醒先等等；每天敲了多少下、最快的一分钟敲了多少下。
const EventEmitter = require('events');
const path = require('path');
const { IS_WIN } = require('./config');
const log = require('./log');

const FLUSH_MS = 10000; // 每 10 秒把攒的次数写进统计（少写磁盘）
const WINDOW_MS = 60000;

class Keyboard extends EventEmitter {
  constructor(settings, stats) {
    super();
    this.settings = settings;
    this.stats = stats;
    this.child = null;
    this.running = false; // 小助手进程的钩子装好了
    this.restarts = 0;
    this.error = '';
    this.times = []; // 最近 60 秒每一下的时间
    this.lastAt = 0;
    this.pending = 0;
    this.peak = 0; // 今天最快的一分钟
    this.peakDay = '';
    this.fake = false; // 测试：没有真钩子，用 inject() 假装按键
  }

  enabled() {
    return this.settings.get('typing') !== false;
  }

  supported() {
    return IS_WIN || this.fake;
  }

  // 钩子在工作（或者测试里在假装）
  active() {
    return this.enabled() && (this.running || this.fake);
  }

  start() {
    this.apply();
    this.settings.on('change', (keys) => { if (keys.includes('typing')) this.apply(); });
    this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);
  }

  apply() {
    if (this.enabled() && IS_WIN) this.startHook();
    else this.stopHook();
    this.emit('status');
  }

  // 用 Clawd 自己的可执行文件以 Node 方式启动小助手进程（Electron 的 ELECTRON_RUN_AS_NODE）
  startHook() {
    if (this.child) return;
    try {
      // eslint-disable-next-line global-require
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, [path.join(__dirname, 'keyboard-hook.js')], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      this.child = child;
      const startedAt = Date.now();
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line === 'R') {
            this.running = true;
            this.error = '';
            log.info('keyboard hook ready');
            this.emit('status');
          } else if (line.startsWith('E')) {
            this.error = line.slice(1).trim() || '装不上键盘钩子';
            log.error('keyboard hook failed', this.error);
            this.emit('status');
          } else if (/^\d+$/.test(line)) {
            this.key(Number(line));
          }
        }
      });
      child.on('error', (err) => {
        this.error = String((err && err.message) || err);
        log.error('keyboard helper error', err);
      });
      child.on('exit', (code) => {
        if (this.child === child) this.child = null;
        this.running = false;
        this.emit('status');
        // 意外退出：过一会儿重启（连着最多 3 次；好好跑了 10 分钟以上再退出的不算连着）
        if (Date.now() - startedAt > 600000) this.restarts = 0;
        if (child.clawdStopping || !this.enabled() || this.restarts >= 3) return;
        this.restarts += 1;
        log.info('keyboard helper exited, restarting', code);
        setTimeout(() => { if (this.enabled() && !this.child) this.startHook(); }, 5000 * this.restarts);
      });
    } catch (err) {
      this.error = String((err && err.message) || err);
      this.child = null;
      log.error('keyboard helper start failed', err);
    }
  }

  // 关掉小助手进程，钩子随进程一起消失
  stopHook() {
    const c = this.child;
    if (!c) return;
    this.child = null;
    this.running = false;
    c.clawdStopping = true;
    try { c.kill(); } catch { /* 已经退出了 */ }
  }

  // 按了 n 下
  key(n = 1) {
    if (!this.enabled()) return;
    const now = Date.now();
    for (let i = 0; i < n; i++) this.times.push(now);
    while (this.times.length && now - this.times[0] > WINDOW_MS) this.times.shift();
    if (this.times.length > 3000) this.times.splice(0, this.times.length - 3000);
    this.lastAt = now;
    this.pending += n;
    const today = new Date().toDateString();
    if (this.peakDay !== today) {
      this.peakDay = today;
      this.peak = this.stats.get('keysPeak') || 0;
    }
    if (this.times.length > this.peak) this.peak = this.times.length;
    this.emit('key', { n, rate: this.rate() });
  }

  // 最近 3 秒平均每秒几下
  rate(win = 3000) {
    const now = Date.now();
    let c = 0;
    for (let i = this.times.length - 1; i >= 0 && now - this.times[i] <= win; i--) c++;
    return Math.round((c / (win / 1000)) * 10) / 10;
  }

  // 多少秒没敲键盘了（从来没敲过 = Infinity）
  typingAgo() {
    return this.lastAt ? (Date.now() - this.lastAt) / 1000 : Infinity;
  }

  flush() {
    if (this.pending) {
      this.stats.add('keys', this.pending);
      this.pending = 0;
    }
    // 过了半夜还没按过键：昨天的峰值不要记到今天
    if (this.peak && this.peakDay === new Date().toDateString()) this.stats.max('keysPeak', this.peak);
  }

  stop() {
    this.flush();
    clearInterval(this.flushTimer);
    this.stopHook();
  }

  // 测试用：假装按了 n 下（每下隔 gapMs）
  inject(n = 1, gapMs = 0) {
    this.fake = true;
    if (!gapMs) { this.key(n); return; }
    let i = 0;
    const tick = () => {
      this.key(1);
      if (++i < n) setTimeout(tick, gapMs);
    };
    tick();
  }

  status() {
    return {
      supported: this.supported(),
      enabled: this.enabled(),
      running: this.running,
      error: this.error,
      today: (this.stats.get('keys') || 0) + this.pending,
      peak: Math.max(this.peak, this.stats.get('keysPeak') || 0),
    };
  }
}

module.exports = { Keyboard };
