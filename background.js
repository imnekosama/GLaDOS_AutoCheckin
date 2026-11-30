// ============================================================================
// 文件名：background.js
// 作用：插件的后台常驻服务脚本（Service Worker），负责定时闹钟、随机时间调度、
//       原生网页点击签到、服务器真实状态核对与失败自动重试
// ============================================================================

// 防并发锁：防止同一时刻触发两次签到，打开两个后台标签页互相干扰
let isCheckingIn = false;

// 【辅助工具 1】延时等待函数（模拟人类停顿思考）
// 参数 ms：需要等待的毫秒数（1000 毫秒 = 1 秒）
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 【辅助工具 2】获取本地时区的今日日期字符串（格式如："2026-12-01"）
function getTodayString() {
  const now = new Date();
  const year = now.getFullYear();
  // getMonth() 返回的是 0~11，所以要 +1；padStart(2, '0') 用于不足两位时在前面补 0
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// 【辅助工具 3】把时间戳格式化为本地日期 Key（如 "2026-12-01"），用于核对服务器签到流水
function formatDateKeyFromTimestamp(ts) {
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return "";
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// 【辅助工具 4】确保每 30 分钟一次的主巡检闹钟始终存在（防止浏览器重启后闹钟丢失）
async function ensurePatrolAlarm() {
  const existing = await chrome.alarms.get("checkInAlarm");
  if (!existing) {
    chrome.alarms.create("checkInAlarm", { delayInMinutes: 1, periodInMinutes: 30 });
    console.log("[闹钟巡检] 已创建每 30 分钟一次的主巡检闹钟。");
  }
}

// 【核心安全配置】确保请求头伪装规则始终生效的函数
// 作用：给插件发出的所有 /api/user/ 请求自动加上官网的 Origin 和 Referer
async function ensureHeaderRules() {
  try {
    const RULES = [{
      id: 1,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'set', value: 'https://glados.cloud' },
          { header: 'Referer', operation: 'set', value: 'https://glados.cloud/console/checkin' }
        ]
      },
      condition: {
        // 拦截所有 glados.cloud/api/user/ 下的接口（包含设置页拉取日历数据的 points 接口等）
        urlFilter: 'glados.cloud/api/user/',
        resourceTypes: ['xmlhttprequest', 'other']
      }
    }];

    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [1],
      addRules: RULES
    });
    console.log("[安全伪装] 请求头伪装规则已确认生效。");
  } catch (error) {
    console.error("[安全伪装] 配置伪装规则时发生错误:", error);
  }
}

// 【核心核对】直接查询服务器 /api/user/points，确认今天是否真的在服务器完成了签到
// 返回值：{ loggedIn: boolean, checkedInToday: boolean, pointsEarned: number, networkError?: boolean }
async function checkTodayCheckinFromServer(todayStr) {
  try {
    const res = await fetch("https://glados.cloud/api/user/points", {
      method: "GET",
      headers: {
        "Accept": "application/json, text/plain, */*"
      },
      credentials: "include"
    });

    if (res.status === 401 || res.status === 403 || res.redirected) {
      return { loggedIn: false, checkedInToday: false, pointsEarned: 0 };
    }

    const data = await res.json().catch(() => null);
    if (!data || data.code !== 0) {
      return { loggedIn: false, checkedInToday: false, pointsEarned: 0 };
    }

    const historyList = Array.isArray(data.history) ? data.history : [];
    for (const item of historyList) {
      if (item && item.business && String(item.business).includes("checkin")) {
        const itemDateKey = formatDateKeyFromTimestamp(item.time);
        if (itemDateKey === todayStr) {
          const pts = parseInt(item.change, 10);
          return {
            loggedIn: true,
            checkedInToday: true,
            pointsEarned: Number.isNaN(pts) ? 0 : pts
          };
        }
      }
    }

    return { loggedIn: true, checkedInToday: false, pointsEarned: 0 };
  } catch (e) {
    // 网络异常时不武断判定为未登录，交由上层处理并允许后续重试
    return { loggedIn: true, checkedInToday: false, pointsEarned: 0, networkError: true };
  }
}

// 【失败兜底】安排 3 ~ 5 分钟后的快速重试闹钟（每天最多快速重试 5 次，防止漏签）
async function scheduleQuickRetry(today) {
  try {
    const data = await chrome.storage.local.get({ retryDate: "", retryCount: 0 });
    let count = (data.retryDate === today) ? Number(data.retryCount) : 0;

    if (count >= 5) {
      console.log("[自动重试] 今日快速重试次数已达上限（5次），后续将由每 30 分钟巡检继续兜底。");
      return;
    }

    count += 1;
    await chrome.storage.local.set({ retryDate: today, retryCount: count });

    // 随机等待 3 ~ 5 分钟后重试
    const retryDelayMinutes = Number((Math.random() * 2 + 3).toFixed(2));
    chrome.alarms.create("retryCheckInAlarm", { delayInMinutes: retryDelayMinutes });
    console.log(`🔁 [自动重试] 已安排今日第 ${count} 次快速重试，将在 ${retryDelayMinutes} 分钟后执行。`);
  } catch (e) {
    console.error("[自动重试] 安排重试闹钟失败:", e);
  }
}

// ============================================================================
// 生命周期与闹钟监听区域
// ============================================================================

// 1. 当插件安装或更新时触发
chrome.runtime.onInstalled.addListener(async () => {
  console.log("插件已安装或更新，正在初始化配置...");
  await ensureHeaderRules();
  await ensurePatrolAlarm();

  // 安装或更新完成后，立即检查一次是否需要签到
  tryCheckIn();
});

// 2. 监听浏览器启动事件 (Chrome 启动时触发)
chrome.runtime.onStartup.addListener(async () => {
  console.log("检测到浏览器启动，正在恢复伪装规则、巡检闹钟并检查签到条件...");
  await ensureHeaderRules();
  await ensurePatrolAlarm();
  tryCheckIn();
});

// 3. 监听所有闹钟触发事件
chrome.alarms.onAlarm.addListener(async (alarm) => {
  // 情况 A：常规每 30 分钟巡检闹钟响起
  if (alarm.name === "checkInAlarm") {
    console.log("定时巡检闹钟触发，开始检查签到条件...");
    tryCheckIn();
  }
  // 情况 B：每日随机延迟闹钟响起（真正开始执行自动签到的时刻！）
  else if (alarm.name === "randomDelayAlarm") {
    console.log("⏰ 随机延迟时间已到！准备执行拟人化自动签到...");
    const data = await chrome.storage.local.get(["notifyEnabled", "lastCheckInDate"]);
    const today = getTodayString();

    if (data.lastCheckInDate !== today) {
      // 再额外加入 1 ~ 20 秒的随机秒级停顿，让触发的“秒数”也完全随机
      const randomSecondsMs = Math.floor(Math.random() * 20000) + 1000;
      console.log(`额外等待 ${(randomSecondsMs / 1000).toFixed(1)} 秒以打乱秒级规律...`);
      await sleep(randomSecondsMs);

      // 执行正式自动签到（第三个参数 false 代表自动签到）
      await performFetch(today, data.notifyEnabled, false);
    } else {
      console.log("今日已完成自动签到，取消本次随机闹钟任务。");
    }
  }
  // 情况 C：失败后的快速重试闹钟响起
  else if (alarm.name === "retryCheckInAlarm") {
    console.log("🔁 快速重试闹钟触发，准备重新尝试自动签到...");
    const data = await chrome.storage.local.get(["notifyEnabled", "lastCheckInDate"]);
    const today = getTodayString();

    if (data.lastCheckInDate !== today) {
      await performFetch(today, data.notifyEnabled, false);
    } else {
      console.log("今日已完成自动签到，取消本次重试任务。");
    }
  }
});

// ============================================================================
// 自动签到条件判断与随机时间调度
// ============================================================================

async function tryCheckIn() {
  try {
    await ensureHeaderRules();
    await ensurePatrolAlarm();

    const data = await chrome.storage.local.get([
      "notifyEnabled",
      "lastCheckInDate",
      "targetHour"
    ]);

    const now = new Date();
    const today = getTodayString();
    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();
    const targetHour = data.targetHour !== undefined ? Number(data.targetHour) : 9;

    console.log(`[状态检查] 今日:${today}, 上次签到:${data.lastCheckInDate}, 当前时间:${currentHour}:${String(currentMinute).padStart(2, '0')}, 目标小时:${targetHour}`);

    // 如果今天已经确认签过到了，直接结束
    if (data.lastCheckInDate === today) {
      console.log("今日已完成签到，无需重复执行。");
      return;
    }

    // 如果当前时间还没有到设定的目标小时，继续等待
    if (currentHour < targetHour) {
      console.log("尚未到达设定的签到小时，继续等待。");
      return;
    }

    // 区分“准点随机触发”与“晚开电脑补签”
    if (currentHour === targetHour) {
      // 检查是否已经安排了随机延迟闹钟或快速重试闹钟
      const existingRandomAlarm = await chrome.alarms.get("randomDelayAlarm");
      if (existingRandomAlarm) {
        const triggerTime = new Date(existingRandomAlarm.scheduledTime).toLocaleTimeString();
        console.log(`今日随机签到闹钟已在排队中，将于 ${triggerTime} 触发。`);
        return;
      }

      const existingRetryAlarm = await chrome.alarms.get("retryCheckInAlarm");
      if (existingRetryAlarm) {
        const triggerTime = new Date(existingRetryAlarm.scheduledTime).toLocaleTimeString();
        console.log(`快速重试闹钟已在排队中，将于 ${triggerTime} 触发。`);
        return;
      }

      // 如果当前已经接近本小时末尾（>= 55 分），不再安排跨小时的长延迟，直接稍等几秒后执行
      if (currentMinute >= 55) {
        const quickWaitMs = Math.floor(Math.random() * 15000) + 5000;
        console.log(`当前已接近设定小时末尾，等待 ${(quickWaitMs / 1000).toFixed(1)} 秒后直接执行签到...`);
        await sleep(quickWaitMs);
        await performFetch(today, data.notifyEnabled, false);
        return;
      }

      // 计算当前小时还剩下多少分钟，生成一个随机分钟数（至少 1 分钟，最多不超过剩余分钟数或 45 分钟）
      const remainingMinutes = Math.max(2, 57 - currentMinute);
      const maxRandomMinutes = Math.min(45, remainingMinutes);
      // 生成带小数的随机分钟（例如 14.37 分钟，即 14 分 22 秒后触发）
      const randomDelayMinutes = Number((Math.random() * (maxRandomMinutes - 1) + 1).toFixed(2));

      chrome.alarms.create("randomDelayAlarm", { delayInMinutes: randomDelayMinutes });
      await chrome.storage.local.set({ scheduledRandomDate: today });

      console.log(`🎲 [拟人调度] 已生成今日随机签到计划！将在 ${randomDelayMinutes} 分钟后自动执行。`);
    } else {
      // currentHour > targetHour：说明用户今天开电脑/打开浏览器时，已经错过了设定的那个小时
      // 触发“自动补签机制”：随机等待 5 ~ 20 秒（等浏览器网络稳定）后立刻补签
      console.log("检测到已超过设定小时且今日未签，启动【自动补签】流程...");
      const catchUpWaitMs = Math.floor(Math.random() * 15000) + 5000;
      console.log(`等待 ${(catchUpWaitMs / 1000).toFixed(1)} 秒后立即执行补签...`);
      await sleep(catchUpWaitMs);
      await performFetch(today, data.notifyEnabled, false);
    }

  } catch (error) {
    console.error("执行 tryCheckIn 检查时发生错误:", error);
  }
}

// ============================================================================
// 【破局引擎】在真实官网主环境（MAIN World）中直接触发官方原生签到按钮
// ============================================================================
async function executeInRealWebPage(modeText) {
  let tempTabId = null;
  try {
    console.log(`[${modeText}] 正在后台打开官网签到页，准备触发官方原生签到按钮...`);

    // 1. 创建官网签到标签页（active: false 静默打开，不抢占用户焦点）
    const tab = await chrome.tabs.create({
      url: "https://glados.cloud/console/checkin",
      active: false
    });
    tempTabId = tab.id;

    // 2. 轮询等待页面彻底加载完成（监听 tab status 变为 complete，最多等 15 秒）
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      try {
        const currentTab = await chrome.tabs.get(tempTabId);
        if (currentTab && currentTab.status === "complete") {
          break;
        }
      } catch (e) {
        break;
      }
    }

    // 3. 页面加载完成后，先注入“可见性伪装与结果旁听器”到网页主世界 (world: "MAIN")
    await chrome.scripting.executeScript({
      target: { tabId: tempTabId },
      world: "MAIN",
      func: () => {
        try {
          Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
          Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        } catch (e) {}

        // 每次执行前重置捕获结果
        window.__gladosCheckinResult = null;
        window.__gladosCheckinRaw = null;

        // 挂载原生 XMLHttpRequest 和 fetch 旁听器
        if (!window.__gladosHooked) {
          window.__gladosHooked = true;

          const rawOpen = XMLHttpRequest.prototype.open;
          const rawSend = XMLHttpRequest.prototype.send;
          XMLHttpRequest.prototype.open = function(method, url, ...rest) {
            this._requestUrl = String(url || '');
            return rawOpen.call(this, method, url, ...rest);
          };
          XMLHttpRequest.prototype.send = function(...args) {
            this.addEventListener('load', function() {
              try {
                if (this._requestUrl.includes('/user/checkin') && !this._requestUrl.includes('/challenge')) {
                  window.__gladosCheckinRaw = this.responseText;
                  try {
                    window.__gladosCheckinResult = JSON.parse(this.responseText);
                  } catch (jsonErr) {
                    window.__gladosCheckinResult = { code: -1, rawText: true, message: String(this.responseText || '').trim() || "签到响应已返回" };
                  }
                }
              } catch (e) {}
            });
            return rawSend.apply(this, args);
          };

          const rawFetch = window.fetch;
          window.fetch = async function(...args) {
            const response = await rawFetch.apply(this, args);
            try {
              const reqUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
              if (reqUrl.includes('/user/checkin') && !reqUrl.includes('/challenge')) {
                const clone = response.clone();
                clone.text().then(txt => {
                  window.__gladosCheckinRaw = txt;
                  try {
                    window.__gladosCheckinResult = JSON.parse(txt);
                  } catch (e) {
                    window.__gladosCheckinResult = { code: -1, rawText: true, message: txt.trim() || "签到响应已返回" };
                  }
                }).catch(() => {});
              }
            } catch (e) {}
            return response;
          };
        }
      }
    });

    // 4. 模拟真人在页面上自然停留 4.5 ~ 6.5 秒
    const humanWaitMs = Math.floor(Math.random() * 2000) + 4500;
    console.log(`[${modeText}] 页面已就绪，正在模拟真人观察页面 ${(humanWaitMs / 1000).toFixed(1)} 秒...`);
    await sleep(humanWaitMs);

    // 5. 在网页主世界中寻找官方签到按钮（button.ckb）并模拟真实点击
    const clickResult = await chrome.scripting.executeScript({
      target: { tabId: tempTabId },
      world: "MAIN",
      func: async () => {
        const sleepInPage = (ms) => new Promise(r => setTimeout(r, ms));

        // 检查是否被跳回登录页
        if (window.location.pathname.includes('login') || window.location.pathname.includes('authenticate')) {
          return { notLoggedIn: true };
        }

        // 等待签到按钮出现在页面上（最多等 10 秒）
        let checkinBtn = document.querySelector('button.ckb');
        for (let w = 0; w < 20 && !checkinBtn; w++) {
          await sleepInPage(500);
          checkinBtn = document.querySelector('button.ckb');
        }

        if (!checkinBtn) {
          return { buttonNotFound: true, error: "页面加载完成但未找到签到按钮" };
        }

        // 【关键修复】如果按钮处于 disabled（禁用）且不是 is-done，说明页面或验证还在加载中
        // 绝不能直接当成“今日已签到”，而是持续等待最多 15 秒直到按钮解锁可点！
        if (checkinBtn.disabled && !checkinBtn.classList.contains('is-done')) {
          for (let d = 0; d < 30; d++) {
            await sleepInPage(500);
            if (!checkinBtn.disabled || checkinBtn.classList.contains('is-done')) {
              break;
            }
          }
        }

        // 如果等待后依然是 disabled 且没有 is-done，判定为页面未就绪，交由上层重试
        if (checkinBtn.disabled && !checkinBtn.classList.contains('is-done')) {
          return {
            success: false,
            needVerify: true,
            error: "签到按钮持续处于禁用状态（页面或验证未就绪），等待自动重试"
          };
        }

        // 如果页面明确带有 is-done 样式，标记 alreadyDoneOnPage，由上层向服务器二次核对
        if (checkinBtn.classList.contains('is-done')) {
          return {
            success: true,
            alreadyDoneOnPage: true,
            data: { code: 1, message: "Checkin Repeats! Please Try Tomorrow (今日已签到)" }
          };
        }

        // 模拟完整鼠标悬停与点击事件序列
        const mouseEvents = ['mouseover', 'mouseenter', 'mousedown', 'mouseup', 'click'];
        mouseEvents.forEach(eventType => {
          const evt = new MouseEvent(eventType, {
            bubbles: true,
            cancelable: true,
            view: window
          });
          checkinBtn.dispatchEvent(evt);
        });

        // 最多轮询等待 15 秒（30 * 500ms），兼容慢响应或人机校验延迟
        for (let i = 0; i < 30; i++) {
          await sleepInPage(500);
          if (window.__gladosCheckinResult) {
            return { success: true, data: window.__gladosCheckinResult };
          }
          if (checkinBtn.classList.contains('is-done')) {
            return {
              success: true,
              alreadyDoneOnPage: true,
              data: { code: 0, message: (checkinBtn.innerText || "").trim() || "CheckIn! Get Points" }
            };
          }
        }

        // 15 秒内没有抓到接口返回，交由上层向服务器二次核对
        const btnText = (checkinBtn.innerText || "").trim();
        return {
          success: false,
          needVerify: true,
          btnText,
          error: "点击签到按钮后等待服务器响应超时"
        };
      }
    });

    if (clickResult && clickResult[0] && clickResult[0].result) {
      return clickResult[0].result;
    }
    return null;

  } catch (error) {
    console.error(`[${modeText}] 网页原生点击签到执行出错:`, error);
    return null;
  } finally {
    // 6. 签到完成后稍作停留再关闭临时标签页
    await sleep(1000);
    if (tempTabId !== null) {
      try {
        await chrome.tabs.remove(tempTabId);
        console.log(`[${modeText}] 已自动清理并关闭临时签到标签页。`);
      } catch (closeErr) {}
    }
  }
}

// ============================================================================
// 主签到入口函数
// ============================================================================
async function performFetch(today, notifyEnabled, isManual = false) {
  const modeText = isManual ? '手动测试' : '自动签到';

  // 防并发拦截：如果当前已经在执行签到，直接跳过
  if (isCheckingIn) {
    console.log(`[${modeText}] 已有签到任务正在执行中，跳过本次重复触发。`);
    return;
  }

  isCheckingIn = true;
  try {
    await ensureHeaderRules();

    // 【前置核对】自动签到前，先向服务器核对登录状态与今日是否已签到
    if (!isManual) {
      const preCheck = await checkTodayCheckinFromServer(today);
      if (!preCheck.loggedIn && !preCheck.networkError) {
        await handleNotLoggedIn(modeText, notifyEnabled, isManual);
        return;
      }
      if (preCheck.checkedInToday) {
        const ptsText = preCheck.pointsEarned > 0 ? ` (本次获得: +${preCheck.pointsEarned} 点)` : "";
        const syncedMsg = `服务器确认今日已完成签到${ptsText}`;
        console.log(`[${modeText}] ${syncedMsg}`);
        await saveHistory(`[自动] ${syncedMsg}`);
        await chrome.storage.local.set({ lastCheckInDate: today });
        if (notifyEnabled !== false) {
          chrome.notifications.create({
            type: "basic",
            iconUrl: "icon.png",
            title: "GLaDOS 自动签到结果",
            message: syncedMsg
          });
        }
        return;
      }
    }

    console.log(`[${modeText}] 开始执行真实网页原生点击签到流程...`);
    const pageResult = await executeInRealWebPage(modeText);

    // 情况 1：明确检测到未登录官网
    if (pageResult && pageResult.notLoggedIn) {
      await handleNotLoggedIn(modeText, notifyEnabled, isManual);
      return;
    }

    // 情况 2：没拿到直接成功结果 -> 先做“是否已登录”与“今日是否已签到”服务器二次核对
    if (!pageResult || pageResult.buttonNotFound || !pageResult.success) {
      await sleep(1500);
      const verifyInfo = await checkTodayCheckinFromServer(today);

      if (!verifyInfo.loggedIn && !verifyInfo.networkError) {
        await handleNotLoggedIn(modeText, notifyEnabled, isManual);
        return;
      }

      // 如果服务器流水显示今天已经签到成功，则视作“实际已签到”，避免误报超时
      if (verifyInfo.checkedInToday) {
        const ptsText = verifyInfo.pointsEarned > 0 ? ` (本次获得: +${verifyInfo.pointsEarned} 点)` : "";
        const recoveredMsg = `签到已完成（响应较慢，已通过服务器记录确认成功）${ptsText}`;
        console.log(`[${modeText}] ${recoveredMsg}`);

        await saveHistory(`[${isManual ? '手动' : '自动'}] ${recoveredMsg}`);
        if (!isManual) {
          await chrome.storage.local.set({ lastCheckInDate: today });
        }
        if (notifyEnabled !== false) {
          chrome.notifications.create({
            type: "basic",
            iconUrl: "icon.png",
            title: isManual ? "GLaDOS 手动测试结果" : "GLaDOS 自动签到结果",
            message: recoveredMsg
          });
        }
        return;
      }

      // 确认服务器确实没签到：记录异常，绝不写入 lastCheckInDate，并安排快速重试
      const failMsg = (pageResult && pageResult.error) ? pageResult.error : "页面加载超时或未找到签到按钮，将自动重试";
      await saveHistory(`[${isManual ? '手动' : '自动'}] ⚠️ ${failMsg}`);
      if (notifyEnabled !== false) {
        chrome.notifications.create({
          type: "basic",
          iconUrl: "icon.png",
          title: isManual ? "GLaDOS 手动测试异常" : "GLaDOS 自动签到异常",
          message: failMsg
        });
      }
      if (!isManual) {
        await scheduleQuickRetry(today);
      }
      return;
    }

    // 情况 3：页面返回了结果，区分“明确的新签到成功”和“疑似已签到/非标准返回”
    const result = pageResult.data;
    console.log(`[${modeText}] 捕获官网原生签到结果:`, result);

    let statusMsg = (result && result.message) ? result.message : "签到完成";
    const msgLower = String(statusMsg).toLowerCase();

    // 判断是否为服务器明确返回的“本次新签到成功”（code === 0 且不含异常字样）
    const isFreshSuccess = Boolean(
      result &&
      result.code === 0 &&
      !pageResult.alreadyDoneOnPage &&
      !result.rawText &&
      !msgLower.includes("cloudflare") &&
      !msgLower.includes("fail") &&
      !msgLower.includes("error")
    );

    // 凡不是明确新签到成功的（例如页面显示 is-done、返回 code: 1 重复签到等），
    // 必须向服务器真实流水二次核对，彻底杜绝“本地显示已签到但服务器没签”！
    if (!isFreshSuccess) {
      await sleep(1500);
      const verifyInfo = await checkTodayCheckinFromServer(today);

      if (!verifyInfo.loggedIn && !verifyInfo.networkError) {
        await handleNotLoggedIn(modeText, notifyEnabled, isManual);
        return;
      }

      if (verifyInfo.checkedInToday) {
        if (verifyInfo.pointsEarned > 0 && !statusMsg.includes("本次获得")) {
          statusMsg += ` (本次获得: +${verifyInfo.pointsEarned} 点)`;
        }
        await saveHistory(`[${isManual ? '手动' : '自动'}] ${statusMsg}`);
        if (!isManual) {
          await chrome.storage.local.set({ lastCheckInDate: today });
          console.log("[状态更新] 经服务器核对确认，已记录今日自动签到日期标识:", today);
        }
        if (notifyEnabled !== false) {
          chrome.notifications.create({
            type: "basic",
            iconUrl: "icon.png",
            title: isManual ? "GLaDOS 手动测试结果" : "GLaDOS 自动签到结果",
            message: statusMsg
          });
        }
        return;
      } else {
        // 服务器查不到今日记录：绝不标记 lastCheckInDate，立刻记录警告并安排自动重试！
        const mismatchMsg = `页面返回异常或未生效（${statusMsg}），服务器日历暂无今日记录，已安排自动重试`;
        console.warn(`[${modeText}] ${mismatchMsg}`);
        await saveHistory(`[${isManual ? '手动' : '自动'}] ⚠️ ${mismatchMsg}`);
        if (notifyEnabled !== false) {
          chrome.notifications.create({
            type: "basic",
            iconUrl: "icon.png",
            title: isManual ? "GLaDOS 手动测试未生效" : "GLaDOS 自动签到未生效（将重试）",
            message: mismatchMsg
          });
        }
        if (!isManual) {
          await scheduleQuickRetry(today);
        }
        return;
      }
    }

    // 明确新签到成功（code === 0）：拼接获得点数
    if (result && result.points !== undefined && Number(result.points) > 0) {
      statusMsg += ` (本次获得: +${Number(result.points)} 点)`;
    } else if (result && result.list && result.list.length > 0) {
      const latestChange = parseInt(result.list[0].change, 10);
      if (!isNaN(latestChange) && latestChange > 0) {
        statusMsg += ` (本次获得: +${latestChange} 点)`;
      }
    }

    await saveHistory(`[${isManual ? '手动' : '自动'}] ` + statusMsg);

    if (!isManual) {
      await chrome.storage.local.set({ lastCheckInDate: today });
      console.log("[状态更新] 已成功记录今日自动签到日期标识:", today);
    } else {
      console.log("[状态更新] 本次为手动测试，不修改自动签到日期标识。");
    }

    if (notifyEnabled !== false) {
      chrome.notifications.create({
        type: "basic",
        iconUrl: "icon.png",
        title: isManual ? "GLaDOS 手动测试结果" : "GLaDOS 自动签到结果",
        message: statusMsg
      });
    }

  } catch (error) {
    console.error(`[${modeText}] 签到过程发生错误:`, error);
    await saveHistory(`[${isManual ? '手动' : '自动'}] ⚠️ 网络连接或解析失败，将自动重试`);
    if (!isManual) {
      await scheduleQuickRetry(today);
    }
  } finally {
    // 无论成功或失败，最终都释放并发锁
    isCheckingIn = false;
  }
}

// 统一处理后台检测到未登录官网时的日志记录与通知提醒
async function handleNotLoggedIn(modeText, notifyEnabled, isManual) {
  const notLoginMsg = "签到失败：检测到当前浏览器未登录 GLaDOS 官网，请先前往官网登录账号！";
  console.warn(`[${modeText}] ${notLoginMsg}`);
  await saveHistory(`[${isManual ? '手动' : '自动'}] ⚠️ ` + notLoginMsg);

  if (notifyEnabled !== false) {
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icon.png",
      title: "GLaDOS 签到失败 (未登录)",
      message: notLoginMsg
    });
  }
}

// ============================================================================
// 本地日志保存与消息通信区域
// ============================================================================

async function saveHistory(msg) {
  try {
    const data = await chrome.storage.local.get({ history: [] });
    const newRecord = {
      time: new Date().toLocaleString(),
      result: msg
    };
    const newHistory = [newRecord, ...data.history].slice(0, 30);
    await chrome.storage.local.set({ history: newHistory });
  } catch (error) {
    console.error("保存历史记录失败:", error);
  }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "forceCheckIn") {
    console.log("收到设置页发来的【手动测试签到】指令");
    const today = getTodayString();
    chrome.storage.local.get(["notifyEnabled"], (data) => {
      performFetch(today, data.notifyEnabled, true);
    });
    sendResponse({ status: "processing" });
  } else if (request.action === "rescheduleAlarm") {
    console.log("收到设置更改通知，正在重新检查签到计划...");
    chrome.alarms.clear("randomDelayAlarm", () => {
      chrome.alarms.clear("retryCheckInAlarm", () => {
        tryCheckIn();
      });
    });
    sendResponse({ status: "rescheduled" });
  }
  return true;
});

chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});