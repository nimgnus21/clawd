// 打字检测的小助手进程（只在 Windows 上，由 keyboard.js 用 Clawd 自己的可执行文件以 Node 方式启动）
//
// 隐私：只数“按下了一个键”。不记录按了哪个键、打了什么字，只把次数告诉 Clawd 主进程（本机管道，不联网）。
//       读 vkCode 只是为了分辨长按时系统自动重复的按键（同一个键没松开不再算）。
//
// 为什么单独一个进程：低级键盘钩子（WH_KEYBOARD_LL）要求装钩子的线程一直在取消息、而且回调必须很快返回，
// 否则全系统的键盘都会卡。放在单独的进程里，Clawd 主进程再忙也不会拖慢你打字；这个进程出了问题也不影响 Clawd。
//
// 怎么等：MsgWaitForMultipleObjects 同时等“有消息（钩子回调）”和“Clawd 主进程退出了”。
//   - 钩子回调只做一件事：计数 +1（立刻返回，不写管道，绝不卡键盘）
//   - 醒来后取掉消息，再把攒下的次数写给主进程
//   - 主进程没了（包括崩溃）就自己退出，钩子随进程一起消失
const fs = require('fs');

const WH_KEYBOARD_LL = 13;
const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_SYSKEYDOWN = 0x0104;
const WM_SYSKEYUP = 0x0105;
const SYNCHRONIZE = 0x00100000;
const QS_ALLINPUT = 0x04ff;
const PM_REMOVE = 1;
const WAIT_OBJECT_0 = 0;

const say = (s) => { try { fs.writeSync(1, s); } catch { process.exit(0); } };

function main() {
  // eslint-disable-next-line global-require
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  koffi.struct('ClawdKbdInfo', { vkCode: 'uint32_t', scanCode: 'uint32_t', flags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  koffi.struct('ClawdMsg', { hwnd: 'intptr_t', message: 'uint32_t', wParam: 'uintptr_t', lParam: 'intptr_t', time: 'uint32_t', x: 'long', y: 'long', priv: 'uint32_t' });
  const HookProc = koffi.proto('intptr_t __stdcall ClawdKbdProc(int nCode, uintptr_t wParam, void *lParam)');
  const SetWindowsHookExW = user32.func('intptr_t __stdcall SetWindowsHookExW(int idHook, ClawdKbdProc *proc, intptr_t hmod, uint32_t threadId)');
  const CallNextHookEx = user32.func('intptr_t __stdcall CallNextHookEx(intptr_t hhk, int nCode, uintptr_t wParam, void *lParam)');
  const PeekMessageW = user32.func('bool __stdcall PeekMessageW(_Out_ ClawdMsg *msg, intptr_t hwnd, uint32_t min, uint32_t max, uint32_t remove)');
  const MsgWaitForMultipleObjects = user32.func('uint32_t __stdcall MsgWaitForMultipleObjects(uint32_t count, intptr_t *handles, bool waitAll, uint32_t ms, uint32_t wakeMask)');
  const GetModuleHandleW = kernel32.func('intptr_t __stdcall GetModuleHandleW(intptr_t name)');
  const OpenProcess = kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)');

  const down = new Set();
  let pending = 0;
  const proc = koffi.register((nCode, wParam, lParam) => {
    try {
      if (nCode >= 0 && lParam) {
        const msg = Number(wParam);
        if (msg === WM_KEYDOWN || msg === WM_SYSKEYDOWN) {
          const { vkCode } = koffi.decode(lParam, 'ClawdKbdInfo');
          if (!down.has(vkCode)) {
            down.add(vkCode);
            pending += 1;
          }
        } else if (msg === WM_KEYUP || msg === WM_SYSKEYUP) {
          down.delete(koffi.decode(lParam, 'ClawdKbdInfo').vkCode);
        }
      }
    } catch {
      // 出什么错都不能挡住按键
    }
    return CallNextHookEx(0, nCode, wParam, lParam);
  }, koffi.pointer(HookProc));

  const parent = OpenProcess(SYNCHRONIZE, false, process.ppid);
  const hook = SetWindowsHookExW(WH_KEYBOARD_LL, proc, GetModuleHandleW(0), 0);
  if (!hook) {
    say('E\n');
    process.exit(1);
  }
  say('R\n');
  const msg = {};
  const handles = [parent];
  for (;;) {
    // 等消息，或者 Clawd 主进程退出；最多等 1 秒（顺便检查一下）
    const r = parent ? MsgWaitForMultipleObjects(1, handles, false, 1000, QS_ALLINPUT) : MsgWaitForMultipleObjects(0, null, false, 1000, QS_ALLINPUT);
    if (parent && r === WAIT_OBJECT_0) process.exit(0);
    while (PeekMessageW(msg, 0, 0, 0, PM_REMOVE)) { /* 线程消息，不用分发；钩子回调在这里面被调用 */ }
    if (pending) {
      say(`${pending}\n`);
      pending = 0;
    }
  }
}

try {
  main();
} catch (err) {
  say(`E ${String((err && err.message) || err).replace(/\n/g, ' ')}\n`);
  process.exit(1);
}
