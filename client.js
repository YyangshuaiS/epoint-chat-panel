/**
 * 新点通讯面板 · 浏览器端（专业办理工作台）
 *
 * 设计依据：docs/plans/2026-11-30-ui-ux-redesign-design.md
 * - main 槽位整页，不替换 DSH 侧栏与主题，不引入任何 UI 库，只用 React + h()；
 * - 页面底色固定 --dsw-alias-bg-layer-1，壁纸插件开启时也不透出壁纸；
 * - 四导航：工作 / 任务清单 / 审计 / 设置；办理 Case 从工作队列进入，不再是独立页签；
 * - 所有外发默认人工确认，发送前展示最终全文，发送结果以 Host 真实返回为准。
 */
window.__ModuleLoader__.load({
  id: '@local/epoint-chat-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef, useLayoutEffect } = React;

    const API = '/epoint-chat-panel/api';
    const PANEL_ID = 'epoint-chat-panel';
    const AI_MARK = '\n\n—— 本消息由 AI 助手代发';

    // ---------- 宿主面板切换 ----------
    let layoutRef = null;
    let pluginCtx = null;
    function resolveLayout(ctx) {
      if (ctx) pluginCtx = ctx;
      const source = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx : null;
      if (!source) return layoutRef;
      try {
        layoutRef = source.get('layout') || layoutRef;
      } catch {
        /* 服务尚未就绪，下次再取 */
      }
      return layoutRef;
    }
    function closePanel() {
      resolveLayout();
      try {
        if (layoutRef && typeof layoutRef.selectPanel === 'function') layoutRef.selectPanel(null);
      } catch (error) {
        console.error('[epoint-chat-panel] 关闭面板失败', error);
      }
    }

    // ---------- API ----------
    async function call(op, args) {
      const response = await fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-epoint-panel': '1' },
        body: JSON.stringify({ op, args: args || {} })
      });
      // 404/405 说明 Host 侧接口还没注册（插件刚启动或未加载），给出可操作的提示
      if (response.status === 404 || response.status === 405) {
        throw new Error('插件接口未就绪：请刷新页面；若仍失败，在 Plugins 里确认「新点通讯面板」已启用');
      }
      const payload = await response.json().catch(() => ({ ok: false, error: '响应不是 JSON（HTTP ' + response.status + '）' }));
      if (!payload || payload.ok !== true) throw new Error((payload && payload.error) || '请求失败');
      return payload.data;
    }

    /** 只接受最后一次发起的结果，旧请求不得覆盖新状态。 */
    function createLatestGuard() {
      let seq = 0;
      return () => {
        seq += 1;
        const mine = seq;
        return () => mine === seq;
      };
    }

    const errorText = (error) => (error instanceof Error ? error.message : String(error));

    // ---------- 格式化 ----------
    const pad2 = (num) => String(num).padStart(2, '0');
    const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

    function fmtTime(value) {
      const num = Number(value);
      if (!num) return '—';
      const date = new Date(num);
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    }
    function fmtClock(value) {
      const num = Number(value);
      if (!num) return '—';
      const date = new Date(num);
      return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
    }
    function fmtDay(value) {
      const num = Number(value);
      if (!num) return '—';
      const date = new Date(num);
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
    }
    function today(offsetDays) {
      const date = new Date();
      date.setDate(date.getDate() + (offsetDays || 0));
      return fmtDay(date.getTime());
    }
    /** '2026-11-30' → '11-30 周一' */
    function dayText(day) {
      const text = String(day || '');
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
      if (!match) return text;
      const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
      return match[2] + '-' + match[3] + ' ' + WEEKDAYS[date.getDay()];
    }
    function relTime(value) {
      const num = Number(value);
      if (!num) return '';
      const diff = Date.now() - num;
      if (diff < 60 * 1000) return '刚刚';
      if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
      if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
      if (diff < 7 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + ' 天前';
      const date = new Date(num);
      return pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
    }
    function excerpt(text, max) {
      const flat = String(text || '').replace(/\s+/g, ' ').trim();
      const limit = max || 120;
      return flat.length > limit ? flat.slice(0, limit) + '…' : flat;
    }
    function prettyJson(value) {
      try {
        return JSON.stringify(value, null, 2);
      } catch {
        return String(value);
      }
    }
    /** 发送预览：与 Host 的 AI 标注规则保持一致，但只用于展示，不参与实际发送拼接。 */
    function composePreview(text) {
      const body = String(text || '').trim();
      if (!body) return '';
      return body.indexOf('本消息由 AI 助手代发') >= 0 ? body : body + AI_MARK;
    }
    async function copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(String(text || ''));
          return true;
        }
      } catch {
        /* 走下面的兜底 */
      }
      try {
        const area = document.createElement('textarea');
        area.value = String(text || '');
        area.setAttribute('readonly', 'readonly');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(area);
        return ok;
      } catch {
        return false;
      }
    }
    function downloadText(filename, content, mime) {
      try {
        const blob = new Blob([content], { type: mime + ';charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        return true;
      } catch {
        return false;
      }
    }

    // ---------- 语义标签 ----------
    const PRIORITY_META = {
      high: { label: '高优先级', short: '高', tone: 'danger' },
      normal: { label: '普通', short: '普通', tone: 'neutral' },
      low: { label: '低优先级', short: '低', tone: 'neutral' }
    };
    const CATEGORY_LABEL = { bug: '缺陷', question: '问题咨询', requirement: '需求', ops: '运维', other: '其他' };
    const TODO_STATUS = {
      new: { label: '待处理', tone: 'brand' },
      in_progress: { label: '办理中', tone: 'warning' },
      follow_up: { label: '待跟进', tone: 'warning' },
      replied: { label: '已回复', tone: 'success' },
      dismissed: { label: '已忽略', tone: 'neutral' }
    };
    const SCOPE_LABEL = { todo: '单条待办', conversation: '整个会话', topic: '关键词', sender: '发送人' };
    const AUDIT_ACTION_LABEL = {
      'case.analyze': '分析案件',
      'todo.create': '生成待办',
      'todo.dismiss': '忽略待办',
      'send.ok': '发送成功',
      'send.fail': '发送失败',
      'send.auto.skipped': '自动发送被拦截',
      'settings.sensitiveWords': '修改敏感词'
    };
    const RESULT_META = {
      ok: { label: '成功', tone: 'success' },
      fail: { label: '失败', tone: 'danger' },
      skip: { label: '跳过', tone: 'warning' }
    };

    function projectName(projects, id) {
      const found = (projects || []).find((item) => item.id === id);
      return found ? found.name : String(id || '');
    }
    function priorityMeta(value) {
      return PRIORITY_META[value] || PRIORITY_META.normal;
    }
    function todoStatusMeta(value) {
      return TODO_STATUS[value] || TODO_STATUS.new;
    }
    function auditActionLabel(action) {
      return AUDIT_ACTION_LABEL[action] || action;
    }

    // ---------- 通用 hooks ----------
    /** 容器实际宽度（不依赖显示器分辨率），用于按容器降级布局。 */
    function useElementWidth(ref) {
      const [width, setWidth] = useState(0);
      useEffect(() => {
        const node = ref.current;
        if (!node) return undefined;
        setWidth(node.clientWidth);
        if (typeof ResizeObserver !== 'function') return undefined;
        const observer = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (entry) setWidth(Math.round(entry.contentRect.width));
        });
        observer.observe(node);
        return () => observer.disconnect();
      }, [ref]);
      return width;
    }
    function widthClass(width) {
      if (!width) return 'epcp-w-lg';
      if (width >= 1500) return 'epcp-w-xl';
      if (width >= 1200) return 'epcp-w-lg';
      if (width >= 900) return 'epcp-w-md';
      return 'epcp-w-sm';
    }
    /** 切走再切回时恢复滚动位置：隐藏时 scrollTop 会被重置，因此只在可见时记录。 */
    function useKeepScroll(ref, active) {
      const saved = useRef(0);
      useEffect(() => {
        const node = ref.current;
        if (!node) return undefined;
        const onScroll = () => {
          if (node.offsetParent !== null) saved.current = node.scrollTop;
        };
        node.addEventListener('scroll', onScroll, { passive: true });
        return () => node.removeEventListener('scroll', onScroll);
      }, [ref]);
      useLayoutEffect(() => {
        const node = ref.current;
        if (node && active) node.scrollTop = saved.current;
      }, [active, ref]);
    }
    /** 最新引用，避免事件监听里读到过期闭包。 */
    function useLatestRef(value) {
      const ref = useRef(value);
      ref.current = value;
      return ref;
    }

    // ---------- 主题守卫：壁纸 / 自定义主题下的可读性兜底 ----------
    function parseRgb(value) {
      const match = /rgba?\(([^)]+)\)/.exec(String(value || ''));
      if (!match) return null;
      const parts = match[1].split(',').map((item) => parseFloat(item));
      if (parts.length < 3 || parts.some((item) => Number.isNaN(item))) return null;
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
    }
    function relativeLuminance(color) {
      const channel = (value) => {
        const v = value / 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
    }
    function contrastRatio(a, b) {
      const l1 = relativeLuminance(a);
      const l2 = relativeLuminance(b);
      const hi = Math.max(l1, l2);
      const lo = Math.min(l1, l2);
      return (hi + 0.05) / (lo + 0.05);
    }
    /**
     * 壁纸插件会把 --dsw-alias-bg-base 置为透明，品牌色也可能被主题改成与底色接近的颜色。
     * 这里实测一次：底色透明就补不透明底；品牌色与底色对比不足 3:1 就改用前景色做主行动。
     * 这样不会出现白底白字的按钮，也不会让正文透到壁纸上。
     */
    function useThemeGuard(ref) {
      useEffect(() => {
        const node = ref.current;
        if (!node) return undefined;
        const apply = () => {
          node.classList.remove('epcp-opaque');
          ['--epcp-bg', '--epcp-surface', '--epcp-subtle', '--epcp-subtle-strong', '--epcp-border', '--epcp-text-2', '--epcp-text-3'].forEach((name) => {
            node.style.removeProperty(name);
          });

          const probe = document.createElement('div');
          probe.setAttribute('aria-hidden', 'true');
          probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:1px;height:1px;pointer-events:none;background:var(--dsw-alias-brand-primary,#315efb);color:var(--dsw-alias-bg-layer-2,#ffffff)';
          node.appendChild(probe);
          let brand = null;
          let surface = null;
          try {
            const probeStyle = getComputedStyle(probe);
            brand = parseRgb(probeStyle.backgroundColor);
            surface = parseRgb(probeStyle.color);
          } finally {
            node.removeChild(probe);
          }

          const pageStyle = getComputedStyle(node);
          const pageBg = parseRgb(pageStyle.backgroundColor);
          const textColor = parseRgb(pageStyle.color);
          const dark = textColor ? relativeLuminance(textColor) > 0.4 : true;

          if (!pageBg || pageBg.a < 0.9) {
            node.classList.add('epcp-opaque');
            node.style.setProperty('--epcp-bg', dark ? '#17191c' : '#f4f5f7');
            node.style.setProperty('--epcp-surface', dark ? '#202327' : '#ffffff');
            node.style.setProperty('--epcp-subtle', dark ? 'rgba(255,255,255,.06)' : 'rgba(15,23,42,.05)');
            node.style.setProperty('--epcp-subtle-strong', dark ? 'rgba(255,255,255,.13)' : 'rgba(15,23,42,.09)');
            node.style.setProperty('--epcp-border', dark ? 'rgba(255,255,255,.16)' : '#d9dee4');
            node.style.setProperty('--epcp-text-2', dark ? 'rgba(255,255,255,.74)' : '#525b66');
            node.style.setProperty('--epcp-text-3', dark ? 'rgba(255,255,255,.56)' : '#6c7681');
          }

          // 主按钮是「品牌底 + 白字」：只有品牌色与白字对比足够才敢用实心主按钮。
          // 之前拿品牌色和面板底色比，白品牌色在深色底上对比很高，导致误判成可用，最终白底白字。
          const onBrand = { r: 255, g: 255, b: 255, a: 1 };
          const brandUsable = Boolean(brand && brand.a > 0.5 && contrastRatio(brand, onBrand) >= 3);
          node.classList.toggle('epcp-brand-low', !brandUsable);
        };

        apply();
        const retry = setTimeout(apply, 1500);
        let debounce = 0;
        const observer = new MutationObserver(() => {
          clearTimeout(debounce);
          debounce = setTimeout(apply, 300);
        });
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
        if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
        return () => {
          clearTimeout(retry);
          clearTimeout(debounce);
          observer.disconnect();
        };
      }, [ref]);
    }

    // ---------- 图标（内联 SVG，装饰图标对读屏隐藏） ----------
    const ICON_PATHS = {
      work: 'M4 12h4l2 3h4l2-3h4M6 5h12l2 7v6H4v-6l2-7Z',
      todo: 'M5 6.5A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5v11A1.5 1.5 0 0 1 17.5 19h-11A1.5 1.5 0 0 1 5 17.5zM8.5 12l2.4 2.4 4.6-4.8',
      report: 'M7 4h10a1 1 0 0 1 1 1v14.5l-3-1.8-3 1.8-3-1.8-3 1.8V5a1 1 0 0 1 1-1ZM9.5 9h5M9.5 12.5h5',
      audit: 'M12 3l7 3v5.5c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3ZM12 8.5V12l2.5 1.5',
      settings: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM19 12a7 7 0 0 0-.12-1.24l2.02-1.58-2-3.46-2.42 1a7 7 0 0 0-2.02-1.18L14 3h-4l-.46 2.54a7 7 0 0 0-2.02 1.18l-2.42-1-2 3.46 2.02 1.58A7 7 0 0 0 5 12c0 .42.04.84.12 1.24l-2.02 1.58 2 3.46 2.42-1a7 7 0 0 0 2.02 1.18L10 21h4l.46-2.54a7 7 0 0 0 2.02-1.18l2.42 1 2-3.46-2.02-1.58c.08-.4.12-.82.12-1.24Z',
      chat: 'M5 5.5h14A1.5 1.5 0 0 1 20.5 7v8a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.5v-3.5H5A1.5 1.5 0 0 1 3.5 15V7A1.5 1.5 0 0 1 5 5.5Z',
      search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM15.5 15.5 20 20',
      sync: 'M4.5 9a8 8 0 0 1 13.5-2.5L20 8.5M20 4v4.5h-4.5M19.5 15a8 8 0 0 1-13.5 2.5L4 15.5M4 20v-4.5h4.5',
      close: 'M6 6l12 12M18 6L6 18',
      down: 'M7 10l5 5 5-5',
      right: 'M10 7l5 5-5 5',
      left: 'M14 7l-5 5 5 5',
      check: 'M5 12.5l4.5 4.5L19 7',
      alert: 'M12 4l9 16H3l9-16ZM12 10v4.5M12 17.5v.01',
      info: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16ZM12 11v5M12 8v.01',
      error: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16ZM9 9l6 6M15 9l-6 6',
      send: 'M4 12l16-8-6 16-2.5-6.5L4 12Z',
      save: 'M5 5h11l3 3v11H5zM8 5v5h7V5M8 19v-6h8v6',
      eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12ZM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z',
      restore: 'M4 9a8 8 0 1 1 3 9M4 4v5h5',
      trash: 'M5 7h14M9 7V5h6v2M7 7l1 13h8l1-13M10.5 11v5M13.5 11v5',
      copy: 'M9 9h10v10H9zM15 9V5H5v10h4',
      external: 'M14 5h5v5M19 5l-8 8M17 14v5H5V7h5',
      plus: 'M12 5v14M5 12h14',
      user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4.5 20a7.5 7.5 0 0 1 15 0',
      code: 'M9 7l-5 5 5 5M15 7l5 5-5 5',
      clock: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16ZM12 8v4.5l3 1.8',
      flag: 'M6 4v16M6 5h11l-2 3.5L17 12H6',
      sparkles: 'M12 4l1.6 4.4L18 10l-4.4 1.6L12 16l-1.6-4.4L6 10l4.4-1.6L12 4ZM18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z',
      download: 'M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19h14',
      link: 'M10 14a4 4 0 0 1 0-5.7l2.3-2.3a4 4 0 1 1 5.7 5.7L16.5 13M14 10a4 4 0 0 1 0 5.7l-2.3 2.3a4 4 0 1 1-5.7-5.7L7.5 11',
      collapse: 'M4 5h16v14H4zM10 5v14',
      filter: 'M4 6h16M7 12h10M10 18h4',
      bell: 'M12 4a5 5 0 0 0-5 5v4l-2 3h14l-2-3V9a5 5 0 0 0-5-5ZM10 19a2 2 0 0 0 4 0',
      shield: 'M12 3l7 3v5.5c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3Z',
      bolt: 'M13 2L4.5 13.5H11L9.5 22 19 10h-6.5L13 2Z',
      edit: 'M4 20h4L19 9l-4-4L4 16v4ZM13.5 6.5l4 4',
      dot: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z'
    };
    function Icon(props) {
      const path = ICON_PATHS[props.name];
      if (!path) return null;
      const size = props.size || 16;
      return h('svg', {
        className: 'epcp-icon' + (props.className ? ' ' + props.className : ''),
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: props.weight || 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false'
      }, h('path', { d: path }));
    }

    // ---------- 设计令牌与组件样式 ----------
    const CSS = `
/* 变量与底色：整页不透明，壁纸插件下也不透底 */
.epcp-page{position:relative;isolation:isolate;height:100%;width:100%;display:flex;flex-direction:column;overflow:hidden;
  --epcp-s1:4px;--epcp-s2:8px;--epcp-s3:12px;--epcp-s4:16px;--epcp-s5:20px;--epcp-s6:24px;--epcp-s8:32px;
  --epcp-bg:var(--dsw-alias-bg-layer-1,#f4f5f7);
  --epcp-surface:var(--dsw-alias-bg-layer-2,#ffffff);
  --epcp-subtle:rgba(15,23,42,.05);
  --epcp-subtle-strong:rgba(15,23,42,.09);
  --epcp-text:var(--dsw-alias-label-primary,#1f2328);
  --epcp-text-2:var(--dsw-alias-label-secondary,#525b66);
  --epcp-text-3:var(--dsw-alias-label-tertiary,#6c7681);
  --epcp-border:var(--dsw-alias-border-l1,#d9dee4);
  --epcp-brand:var(--dsw-alias-brand-primary,#315efb);
  --epcp-on-brand:#ffffff;
  --epcp-danger:var(--dsw-alias-state-error-primary,#c9372c);
  --epcp-warning:var(--dsw-alias-state-warn-primary,#b25e09);
  --epcp-success:var(--dsw-alias-state-success-primary,#1f7a33);
  --epcp-brand-soft:rgba(49,94,251,.1);
  --epcp-shadow:0 8px 24px rgba(15,23,42,.16),0 2px 6px rgba(15,23,42,.08);
  background:var(--epcp-bg);color:var(--epcp-text);
  font-family:"PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",system-ui,-apple-system,"Segoe UI",sans-serif;
  font-size:14px;line-height:22px;-webkit-font-smoothing:antialiased;
}
@supports (color:color-mix(in srgb,red 10%,blue)){
  .epcp-page{--epcp-subtle:color-mix(in srgb,var(--epcp-text) 5%,var(--epcp-surface));
    --epcp-subtle-strong:color-mix(in srgb,var(--epcp-text) 10%,var(--epcp-surface));
    --epcp-brand-soft:color-mix(in srgb,var(--epcp-brand) 12%,var(--epcp-surface));}
}
.epcp-page[hidden]{display:none!important}
.epcp-page *{box-sizing:border-box}
.epcp-page button,.epcp-page input,.epcp-page select,.epcp-page textarea{font:inherit;color:inherit}
.epcp-page button{cursor:pointer}
.epcp-page :focus-visible{outline:2px solid var(--epcp-brand);outline-offset:2px;border-radius:4px}
.epcp-page ::selection{background:var(--epcp-brand-soft)}
.epcp-srOnly{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}

/* 骨架 */
.epcp-shell{flex:1;min-height:0;display:flex;align-items:stretch}
.epcp-sidenav{width:184px;flex:0 0 auto;display:flex;flex-direction:column;gap:2px;padding:12px 8px;
  border-right:1px solid var(--epcp-border);background:var(--epcp-bg)}
.epcp-navBtn{display:flex;align-items:center;gap:10px;height:36px;padding:0 10px;border:0;border-radius:6px;
  background:transparent;color:var(--epcp-text-2);text-align:left;font-size:13px;line-height:20px;transition:background 120ms,color 120ms}
.epcp-navBtn:hover{background:var(--epcp-subtle);color:var(--epcp-text)}
.epcp-navBtn[aria-current="page"]{background:var(--epcp-brand-soft);color:var(--epcp-brand);font-weight:600}
.epcp-navBtn .epcp-icon{flex:0 0 auto}
.epcp-navLabel{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.epcp-navCount{min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--epcp-brand);color:var(--epcp-on-brand);
  font-size:12px;line-height:18px;text-align:center;font-variant-numeric:tabular-nums}
.epcp-navFoot{margin-top:auto;padding:10px 10px 4px;border-top:1px solid var(--epcp-border);display:flex;flex-direction:column;gap:4px}
.epcp-navFootText{font-size:12px;line-height:18px;color:var(--epcp-text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.epcp-navStatus{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--epcp-text-2)}

/* 主区 */
.epcp-main{flex:1;min-width:0;display:flex;flex-direction:column;background:var(--epcp-surface)}
.epcp-header{height:48px;flex:0 0 auto;display:flex;align-items:center;gap:12px;padding:0 16px;
  border-bottom:1px solid var(--epcp-border);background:var(--epcp-surface)}
.epcp-headerText{display:flex;align-items:baseline;gap:10px;min-width:0}
.epcp-headerTitle{font-size:14px;font-weight:600;white-space:nowrap}
.epcp-headerSub{font-size:12px;color:var(--epcp-text-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.epcp-headerActions{margin-left:auto;display:flex;align-items:center;gap:8px}
.epcp-content{flex:1;min-height:0;display:flex;flex-direction:column}
.epcp-contentPane{flex:1;min-height:0;display:flex;flex-direction:column}
.epcp-workBar{flex:0 0 auto;display:flex;align-items:center;gap:12px;padding:8px 12px;border-bottom:1px solid var(--epcp-border);background:var(--epcp-surface)}
.epcp-workBarText{display:flex;flex-direction:column;gap:0;min-width:0}
.epcp-workBarTitle{font-size:13px;line-height:20px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.epcp-w-sm .epcp-workBar{padding:6px 8px}
.epcp-connState{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px;border-radius:14px;
  background:var(--epcp-subtle);font-size:12px;color:var(--epcp-text-2);white-space:nowrap}
.epcp-footBar{flex:0 0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:14px;padding:6px 16px;
  border-top:1px solid var(--epcp-border);font-size:12px;line-height:18px;color:var(--epcp-text-3);background:var(--epcp-surface)}

/* 页面 / 分栏 */
.epcp-pageScroll{flex:1;min-height:0;overflow:auto;padding:20px 24px 32px}
.epcp-w-md .epcp-pageScroll,.epcp-w-sm .epcp-pageScroll{padding:14px 16px 24px}
.epcp-pageHead{display:flex;align-items:flex-start;gap:16px;margin-bottom:16px}
.epcp-pageTitle{margin:0;font-size:20px;line-height:28px;font-weight:600}
.epcp-pageSub{margin:2px 0 0;font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-pageHeadActions{margin-left:auto;display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.epcp-split{flex:1;min-height:0;display:flex;align-items:stretch}
.epcp-pane{display:flex;flex-direction:column;min-height:0;min-width:0;background:var(--epcp-surface)}
.epcp-pane + .epcp-pane{border-left:1px solid var(--epcp-border)}
.epcp-paneHead{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--epcp-border)}
.epcp-paneTitle{font-size:15px;line-height:22px;font-weight:600;display:flex;align-items:center;gap:8px;min-width:0}
.epcp-paneSub{font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-paneBody{flex:1;min-height:0;overflow:auto;padding:8px 10px 16px}
.epcp-paneBody.is-flush{padding:0}
.epcp-paneFoot{flex:0 0 auto;padding:10px 14px;border-top:1px solid var(--epcp-border);background:var(--epcp-surface)}
.epcp-paneActions{margin-left:auto;display:flex;align-items:center;gap:6px}
.epcp-queue{width:360px;flex:0 0 auto}
.epcp-queueCase{width:280px;flex:0 0 auto}
.epcp-detail{flex:1;min-width:0}

/* 筛选区 */
.epcp-filters{flex:0 0 auto;display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-bottom:1px solid var(--epcp-border)}
.epcp-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.epcp-grow{flex:1;min-width:0}

/* 按钮 */
.epcp-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 12px;
  border:1px solid var(--epcp-border);border-radius:6px;background:var(--epcp-surface);color:var(--epcp-text);
  font-size:13px;line-height:20px;white-space:nowrap;transition:background 120ms,border-color 120ms,color 120ms}
.epcp-btn:hover:not(:disabled){background:var(--epcp-subtle)}
.epcp-btn:active:not(:disabled){background:var(--epcp-subtle-strong)}
.epcp-btn:disabled{opacity:.5;cursor:not-allowed}
.epcp-btn.is-primary{background:var(--epcp-brand);border-color:var(--epcp-brand);color:var(--epcp-on-brand);font-weight:500}
.epcp-btn.is-primary:hover:not(:disabled){background:var(--epcp-brand);filter:brightness(.96)}
.epcp-btn.is-danger{color:var(--epcp-danger);border-color:var(--epcp-border);background:var(--epcp-surface)}
.epcp-btn.is-danger:hover:not(:disabled){background:var(--epcp-subtle);border-color:var(--epcp-danger)}
.epcp-btn.is-ghost{background:transparent;border-color:transparent}
.epcp-btn.is-ghost:hover:not(:disabled){background:var(--epcp-subtle)}
.epcp-btn.is-sm{height:26px;padding:0 8px;font-size:12px;line-height:18px}
.epcp-btn.is-block{width:100%}
.epcp-iconBtn{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;
  border:1px solid transparent;border-radius:6px;background:transparent;color:var(--epcp-text-2);transition:background 120ms,color 120ms}
.epcp-iconBtn:hover:not(:disabled){background:var(--epcp-subtle);color:var(--epcp-text)}
.epcp-iconBtn:disabled{opacity:.45;cursor:not-allowed}
.epcp-iconBtn.is-active{background:var(--epcp-brand-soft);color:var(--epcp-brand)}
.epcp-iconBtn.is-sm{width:26px;height:26px}

/* 分段 / 输入 */
.epcp-seg{display:inline-flex;padding:2px;gap:2px;border-radius:8px;background:var(--epcp-subtle)}
.epcp-segBtn{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;border:0;border-radius:6px;
  background:transparent;color:var(--epcp-text-2);font-size:13px;line-height:20px}
.epcp-segBtn[aria-pressed="true"]{background:var(--epcp-surface);color:var(--epcp-text);font-weight:600;box-shadow:0 1px 2px rgba(15,23,42,.12)}
.epcp-segBtn:hover{color:var(--epcp-text)}
.epcp-segCount{font-size:12px;color:var(--epcp-text-3);font-variant-numeric:tabular-nums}
.epcp-field{display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:18px;color:var(--epcp-text-2)}
.epcp-fieldLabel{font-weight:500;display:inline-flex;align-items:center;gap:4px}
.epcp-fieldHint{color:var(--epcp-text-3)}
.epcp-fieldError{color:var(--epcp-danger)}
.epcp-req{color:var(--epcp-danger)}
.epcp-input,.epcp-select{height:32px;padding:0 10px;border:1px solid var(--epcp-border);border-radius:6px;
  background:var(--epcp-surface);color:var(--epcp-text);font-size:13px;line-height:20px;min-width:0}
.epcp-select{padding-right:6px;max-width:100%}
.epcp-input:hover,.epcp-select:hover{border-color:var(--epcp-text-3)}
.epcp-input:disabled,.epcp-select:disabled{background:var(--epcp-subtle);color:var(--epcp-text-3);cursor:not-allowed}
.epcp-input.is-wide{width:220px}
.epcp-input.is-block{width:100%}
.epcp-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--epcp-text-2);cursor:pointer}
.epcp-check input{width:15px;height:15px;margin:0;accent-color:var(--epcp-brand)}
.epcp-textarea{width:100%;min-height:200px;padding:10px 12px;border:1px solid var(--epcp-border);border-radius:6px;
  background:var(--epcp-surface);color:var(--epcp-text);font-size:14px;line-height:22px;resize:vertical;box-sizing:border-box}
.epcp-textarea.is-mono{font-family:"Cascadia Code",SFMono-Regular,Consolas,ui-monospace,monospace;font-size:13px;line-height:21px}
.epcp-textarea:focus{border-color:var(--epcp-brand)}

/* 文本 */
.epcp-mono{font-family:"Cascadia Code",SFMono-Regular,Consolas,ui-monospace,monospace;font-size:12px;line-height:20px}
.epcp-meta{font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-bodyText{font-size:14px;line-height:22px;white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal}
.epcp-clamp2{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.epcp-clamp3{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.epcp-strong{font-weight:600}

/* 徽标 */
.epcp-badge{display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:4px;
  background:var(--epcp-subtle);color:var(--epcp-text-2);font-size:12px;line-height:18px;white-space:nowrap}
.epcp-badge.is-brand{background:var(--epcp-brand-soft);color:var(--epcp-brand)}
.epcp-badge.is-success{background:rgba(31,122,51,.12);color:var(--epcp-success)}
.epcp-badge.is-warning{background:rgba(178,94,9,.14);color:var(--epcp-warning)}
.epcp-badge.is-danger{background:rgba(201,55,44,.12);color:var(--epcp-danger)}
@supports (color:color-mix(in srgb,red 10%,blue)){
  .epcp-badge.is-success{background:color-mix(in srgb,var(--epcp-success) 14%,var(--epcp-surface))}
  .epcp-badge.is-warning{background:color-mix(in srgb,var(--epcp-warning) 16%,var(--epcp-surface))}
  .epcp-badge.is-danger{background:color-mix(in srgb,var(--epcp-danger) 14%,var(--epcp-surface))}
}
.epcp-dot{width:7px;height:7px;border-radius:50%;background:var(--epcp-text-3);flex:0 0 auto}
.epcp-dot.is-on{background:var(--epcp-success)}
.epcp-dot.is-off{background:var(--epcp-danger)}
.epcp-dot.is-idle{background:var(--epcp-warning)}

/* 提示 */
.epcp-alert{display:flex;gap:10px;padding:10px 12px;border:1px solid var(--epcp-border);border-left-width:3px;
  border-radius:6px;background:var(--epcp-subtle);font-size:13px;line-height:20px;color:var(--epcp-text)}
.epcp-alert + .epcp-alert{margin-top:8px}
.epcp-alert.is-info{border-left-color:var(--epcp-brand);background:var(--epcp-brand-soft)}
.epcp-alert.is-success{border-left-color:var(--epcp-success)}
.epcp-alert.is-warning{border-left-color:var(--epcp-warning)}
.epcp-alert.is-error{border-left-color:var(--epcp-danger)}
.epcp-alertIcon{flex:0 0 auto;margin-top:2px}
.epcp-alert.is-info .epcp-alertIcon{color:var(--epcp-brand)}
.epcp-alert.is-success .epcp-alertIcon{color:var(--epcp-success)}
.epcp-alert.is-warning .epcp-alertIcon{color:var(--epcp-warning)}
.epcp-alert.is-error .epcp-alertIcon{color:var(--epcp-danger)}
.epcp-alertBody{flex:1;min-width:0}
.epcp-alertTitle{font-weight:600;margin-bottom:2px}
.epcp-alertActions{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.epcp-notice{margin-top:12px}

/* 空态 / 骨架 / 加载 */
.epcp-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;
  padding:36px 20px;text-align:center;color:var(--epcp-text-3)}
.epcp-emptyIcon{color:var(--epcp-text-3);opacity:.8;margin-bottom:2px}
.epcp-emptyTitle{font-size:14px;line-height:22px;font-weight:600;color:var(--epcp-text-2)}
.epcp-emptyDesc{font-size:12px;line-height:18px;max-width:320px}
.epcp-emptyAction{margin-top:8px}
.epcp-skel{height:14px;border-radius:4px;background:var(--epcp-subtle-strong);margin-bottom:10px;
  animation:epcpPulse 1.4s ease-in-out infinite}
.epcp-skel.is-title{height:20px;width:45%}
.epcp-skel.is-short{width:60%}
@keyframes epcpPulse{0%,100%{opacity:.55}50%{opacity:1}}
.epcp-spinner{display:inline-block;width:14px;height:14px;border-radius:50%;
  border:2px solid var(--epcp-subtle-strong);border-top-color:var(--epcp-brand);animation:epcpSpin .8s linear infinite;flex:0 0 auto}
.epcp-btn.is-primary .epcp-spinner{border-color:currentColor;border-top-color:transparent;opacity:.8}
@keyframes epcpSpin{to{transform:rotate(360deg)}}

/* 列表项 */
.epcp-list{display:flex;flex-direction:column;gap:4px}
.epcp-item{position:relative;display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid transparent;
  border-radius:6px;background:transparent;text-align:left;width:100%;transition:background 120ms}
.epcp-item + .epcp-item{border-top-color:var(--epcp-border)}
.epcp-item:hover{background:var(--epcp-subtle)}
.epcp-item[aria-selected="true"]{background:var(--epcp-brand-soft);border-color:var(--epcp-brand-soft)}
.epcp-item[aria-selected="true"]::before{content:"";position:absolute;left:0;top:8px;bottom:8px;width:2px;
  border-radius:2px;background:var(--epcp-brand)}
.epcp-itemHead{display:flex;align-items:center;gap:8px;min-width:0}
.epcp-itemTitle{flex:1;min-width:0;font-size:13px;line-height:20px;font-weight:600;overflow:hidden;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.epcp-itemTime{flex:0 0 auto;font-size:12px;line-height:18px;color:var(--epcp-text-3);font-variant-numeric:tabular-nums}
.epcp-itemPreview{font-size:13px;line-height:20px;color:var(--epcp-text-2);display:-webkit-box;
  -webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.epcp-itemTags{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:2px}
.epcp-itemTail{display:flex;align-items:center;gap:6px;margin-top:4px;flex-wrap:wrap}

/* 详情块 */
.epcp-detailHead{padding:14px 16px;border-bottom:1px solid var(--epcp-border);display:flex;flex-direction:column;gap:6px}
.epcp-detailTitle{margin:0;font-size:16px;line-height:24px;font-weight:600;overflow-wrap:anywhere}
.epcp-detailMeta{display:flex;flex-wrap:wrap;gap:6px 10px;font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-detailBody{flex:1;min-height:0;overflow:auto;padding:14px 16px 24px;display:flex;flex-direction:column;gap:12px}
.epcp-section{display:flex;flex-direction:column;gap:6px}
.epcp-sectionTitle{font-size:13px;line-height:20px;font-weight:600;display:flex;align-items:center;gap:6px}
.epcp-sectionSub{font-size:12px;line-height:18px;color:var(--epcp-text-3);font-weight:400}
.epcp-quote{padding:10px 12px;border-radius:6px;background:var(--epcp-subtle);font-size:14px;line-height:22px;
  white-space:pre-wrap;overflow-wrap:anywhere;color:var(--epcp-text-2)}
.epcp-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}

/* 时间线 */
.epcp-timeline{display:flex;flex-direction:column;gap:0;padding:4px 0 8px}
.epcp-msg{display:grid;grid-template-columns:32px 1fr;gap:10px;padding:10px 16px;border-bottom:1px solid var(--epcp-border)}
.epcp-msg:last-child{border-bottom:0}
.epcp-msgAvatar{width:28px;height:28px;border-radius:50%;background:var(--epcp-subtle-strong);color:var(--epcp-text-2);
  display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:600}
.epcp-msg.isMine .epcp-msgAvatar{background:var(--epcp-brand-soft);color:var(--epcp-brand)}
.epcp-msgMain{min-width:0}
.epcp-msgMeta{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-msgWho{font-weight:600;color:var(--epcp-text-2);font-size:13px;line-height:20px}
.epcp-msg.isMine .epcp-msgWho{color:var(--epcp-brand)}
.epcp-msgText{margin-top:2px;font-size:14px;line-height:22px;white-space:pre-wrap;overflow-wrap:anywhere;word-break:normal}
.epcp-msgText.is-code{font-family:"Cascadia Code",SFMono-Regular,Consolas,ui-monospace,monospace;font-size:13px;line-height:21px;
  background:var(--epcp-subtle);border-radius:6px;padding:8px 10px;margin-top:4px;max-height:320px;overflow:auto}
.epcp-msgMore{margin-top:4px;padding:0;border:0;background:transparent;color:var(--epcp-brand);font-size:12px;line-height:18px}
.epcp-dayDivider{display:flex;align-items:center;gap:10px;padding:10px 16px 4px;font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-dayDivider::after{content:"";flex:1;height:1px;background:var(--epcp-border)}

/* 证据 */
.epcp-evidence{padding:8px 0}
.epcp-evidenceItem{display:flex;flex-direction:column;gap:4px;padding:8px 14px;border-bottom:1px solid var(--epcp-border)}
.epcp-evidenceItem:last-child{border-bottom:0}
.epcp-evidenceLoc{font-size:12px;line-height:20px;color:var(--epcp-brand);overflow-wrap:anywhere;word-break:normal;
  font-family:"Cascadia Code",SFMono-Regular,Consolas,ui-monospace,monospace}
.epcp-evidenceText{font-family:"Cascadia Code",SFMono-Regular,Consolas,ui-monospace,monospace;font-size:12px;line-height:20px;
  color:var(--epcp-text-2);white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:6;
  -webkit-box-orient:vertical;overflow:hidden}
.epcp-evidenceText.is-open{display:block;-webkit-line-clamp:initial}
.epcp-countLine{font-size:12px;line-height:18px;color:var(--epcp-text-3);padding:8px 14px}

/* 草稿 */
.epcp-draftBar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 14px;
  border-bottom:1px solid var(--epcp-border);background:var(--epcp-surface)}
.epcp-draftStatus{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-draftStatus.is-dirty{color:var(--epcp-warning)}
.epcp-draftStatus.is-error{color:var(--epcp-danger)}
.epcp-draftStatus.is-saved{color:var(--epcp-success)}
.epcp-editor{flex:1;min-height:0;display:flex;flex-direction:column;padding:10px 14px;gap:8px}
.epcp-editor .epcp-textarea{flex:1;min-height:320px;max-height:100%}
.epcp-send{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--epcp-border);padding:10px 14px}
.epcp-sendTarget{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;line-height:20px}
.epcp-sendTargetLabel{color:var(--epcp-text-3);font-size:12px}
.epcp-receipt{padding:8px 10px;border-radius:6px;background:rgba(31,122,51,.1);color:var(--epcp-success);
  font-size:12px;line-height:18px;overflow-wrap:anywhere}
@supports (color:color-mix(in srgb,red 10%,blue)){
  .epcp-receipt{background:color-mix(in srgb,var(--epcp-success) 12%,var(--epcp-surface))}
}

/* 三栏办理 */
.epcp-caseCols{flex:1;min-height:0;display:flex;align-items:stretch}
.epcp-caseCol{display:flex;flex-direction:column;min-height:0;min-width:0}
.epcp-caseCol + .epcp-caseCol{border-left:1px solid var(--epcp-border)}
.epcp-caseCol.is-source{width:clamp(300px,26%,360px);flex:0 0 auto}
.epcp-caseCol.is-evidence{width:clamp(280px,24%,340px);flex:0 0 auto}
.epcp-caseCol.is-draft{flex:1;min-width:480px}
.epcp-caseColHead{flex:0 0 auto;height:42px;display:flex;align-items:center;gap:8px;padding:0 14px;
  border-bottom:1px solid var(--epcp-border);background:var(--epcp-surface)}
.epcp-caseColTitle{font-size:13px;line-height:20px;font-weight:600;display:flex;align-items:center;gap:6px}
.epcp-caseColSub{font-size:12px;line-height:18px;color:var(--epcp-text-3);margin-left:auto}
.epcp-caseBody{flex:1;min-height:0;overflow:auto}

/* 描述列表 */
.epcp-dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px 20px;margin:0}
.epcp-dlItem{display:flex;flex-direction:column;gap:2px;min-width:0}
.epcp-dlLabel{font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-dlValue{font-size:13px;line-height:20px;overflow-wrap:anywhere}

/* 卡片 */
.epcp-card{border:1px solid var(--epcp-border);border-radius:8px;background:var(--epcp-surface);
  padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.epcp-card + .epcp-card{margin-top:12px}
.epcp-cardHead{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.epcp-cardTitle{font-size:15px;line-height:22px;font-weight:600}
.epcp-cardDesc{font-size:12px;line-height:18px;color:var(--epcp-text-3)}

/* 表格 */
.epcp-tableWrap{overflow:auto;border:1px solid var(--epcp-border);border-radius:8px;background:var(--epcp-surface)}
.epcp-table{width:100%;border-collapse:collapse;font-size:13px;line-height:20px}
.epcp-table th{position:sticky;top:0;z-index:1;text-align:left;padding:8px 10px;background:var(--epcp-surface);
  border-bottom:1px solid var(--epcp-border);font-size:12px;line-height:18px;color:var(--epcp-text-3);font-weight:600;white-space:nowrap}
.epcp-table td{padding:8px 10px;border-bottom:1px solid var(--epcp-border);vertical-align:top;overflow-wrap:anywhere}
.epcp-table tr:last-child td{border-bottom:0}
.epcp-table tbody tr:hover{background:var(--epcp-subtle)}
.epcp-table .is-num{font-variant-numeric:tabular-nums;color:var(--epcp-text-3);width:56px}
.epcp-table .is-time{width:150px;font-variant-numeric:tabular-nums;color:var(--epcp-text-3);white-space:nowrap}
.epcp-table .is-action{width:160px}
.epcp-table .is-result{width:88px}
.epcp-table .is-ops{width:72px;text-align:right}
.epcp-table .is-target{width:280px}
.epcp-table .is-source{width:210px;min-width:180px}
.epcp-sourceCell{display:flex;flex-direction:column;gap:2px;font-size:13px;line-height:20px;overflow-wrap:anywhere}
.epcp-sourceMore{font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-tableDetail{background:var(--epcp-subtle);padding:10px 14px;border-radius:6px}
.epcp-payload{font-family:"Cascadia Code",SFMono-Regular,Consolas,ui-monospace,monospace;font-size:12px;line-height:20px;
  white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow:auto;margin:0}

/* 分组 */
.epcp-dayGroup{margin-top:16px}
.epcp-dayGroupHead{display:flex;align-items:center;gap:10px;padding:8px 2px;border-bottom:1px solid var(--epcp-border)}
.epcp-dayTitle{font-size:14px;line-height:22px;font-weight:600}
.epcp-dayCount{font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-dayActions{margin-left:auto;display:flex;align-items:center;gap:6px}
.epcp-inlineEdit{display:flex;flex-direction:column;gap:8px;padding:10px;border:1px solid var(--epcp-brand);border-radius:6px;
  background:var(--epcp-surface)}

/* 浮层 */
.epcp-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:24px;
  background:rgba(15,23,42,.42);animation:epcpFadeIn 160ms ease-out}
@keyframes epcpFadeIn{from{opacity:0}to{opacity:1}}
.epcp-modal{display:flex;flex-direction:column;width:100%;max-width:560px;max-height:calc(100% - 24px);
  border-radius:10px;background:var(--epcp-surface);box-shadow:var(--epcp-shadow);overflow:hidden;
  animation:epcpSlideIn 180ms ease-out}
.epcp-modal.is-wide{max-width:760px}
.epcp-modal.is-narrow{max-width:420px}
@keyframes epcpSlideIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.epcp-modalHead{flex:0 0 auto;display:flex;align-items:flex-start;gap:10px;padding:16px 16px 12px;border-bottom:1px solid var(--epcp-border)}
.epcp-modalTitle{margin:0;font-size:16px;line-height:24px;font-weight:600;flex:1}
.epcp-modalDesc{margin:2px 0 0;font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-modalBody{flex:1;min-height:0;overflow:auto;padding:16px;display:flex;flex-direction:column;gap:12px}
.epcp-modalFoot{flex:0 0 auto;display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;
  border-top:1px solid var(--epcp-border);background:var(--epcp-surface)}
.epcp-modalFoot .epcp-grow{flex:1}
.epcp-toast{position:fixed;right:24px;bottom:24px;z-index:80;display:flex;align-items:flex-start;gap:8px;
  max-width:420px;padding:10px 12px;border-radius:8px;background:var(--epcp-surface);border:1px solid var(--epcp-border);
  box-shadow:var(--epcp-shadow);font-size:13px;line-height:20px;animation:epcpSlideIn 160ms ease-out}
.epcp-toastText{flex:1;min-width:0;overflow-wrap:anywhere}
.epcp-toast.is-error{border-color:var(--epcp-danger);color:var(--epcp-danger)}
.epcp-toast.is-success{border-color:var(--epcp-success)}
.epcp-toast.is-warning{border-color:var(--epcp-warning)}

/* 状态边界 */
.epcp-boundary{display:flex;flex-direction:column;gap:8px}
.epcp-inlineLoading{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--epcp-text-3)}

/* 空/加载占位在详情栏 */
.epcp-placeholder{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;height:100%;
  padding:32px 20px;text-align:center;color:var(--epcp-text-3);font-size:13px;line-height:20px}

/* 响应式：按容器宽度降级 */
.epcp-w-md .epcp-sidenav{width:56px;padding:10px 6px}
.epcp-w-md .epcp-navLabel,.epcp-w-md .epcp-navCount,.epcp-w-md .epcp-navText{display:none}
.epcp-w-md .epcp-navBtn{justify-content:center;padding:0}
.epcp-w-md .epcp-navFoot{display:none}
.epcp-w-md .epcp-queue{width:320px}
.epcp-w-md .epcp-queueCase{width:240px}
.epcp-w-md .epcp-caseCol.is-draft{min-width:0}
.epcp-w-sm .epcp-sidenav{width:56px;padding:10px 6px}
.epcp-w-sm .epcp-navLabel,.epcp-w-sm .epcp-navCount,.epcp-w-sm .epcp-navFoot{display:none}
.epcp-w-sm .epcp-navBtn{justify-content:center;padding:0}
.epcp-w-sm .epcp-headerSub{display:none}
.epcp-w-sm .epcp-queue{width:100%}
.epcp-w-sm .epcp-split{flex-direction:column}
.epcp-w-sm .epcp-pane.detailOnly{display:none}
.epcp-w-sm .epcp-queueBack{display:inline-flex}
.epcp-w-sm .epcp-caseCol,.epcp-w-md .epcp-caseCol.is-source,.epcp-w-md .epcp-caseCol.is-evidence{width:100%;flex:1;min-width:0}
.epcp-w-sm .epcp-caseCols,.epcp-w-md .epcp-caseCols{flex-direction:column}

/* 减少动效 */
@media (prefers-reduced-motion:reduce){
  .epcp-overlay,.epcp-modal,.epcp-toast{animation:none}
  .epcp-skel{animation:none;opacity:.8}
  .epcp-spinner{animation-duration:2s}
  .epcp-btn,.epcp-item,.epcp-navBtn{transition:none}
}

/* 运行时兜底：宿主品牌色与底色对比不足时（壁纸/自定义主题），改用前景色做高对比主行动 */
.epcp-page.epcp-brand-low{
  --epcp-brand:var(--epcp-text);
  --epcp-brand-soft:var(--epcp-subtle-strong);
  --epcp-on-brand:var(--epcp-bg);
}
.epcp-page.epcp-brand-low .epcp-btn.is-primary{
  background:color-mix(in srgb,var(--epcp-text) 18%,transparent);
  border-color:var(--epcp-text);
  color:var(--epcp-text);
  font-weight:600;
}
.epcp-page.epcp-brand-low .epcp-btn.is-primary:hover:not(:disabled){background:color-mix(in srgb,var(--epcp-text) 26%,transparent)}
.epcp-page.epcp-brand-low .epcp-btn.is-primary .epcp-spinner{border-color:currentColor;border-top-color:transparent}
.epcp-page.epcp-brand-low .epcp-badge.is-brand{background:var(--epcp-subtle-strong);color:var(--epcp-text)}
.epcp-page.epcp-brand-low .epcp-evidenceLoc{color:var(--epcp-text);text-decoration:underline;text-underline-offset:2px}
.epcp-page.epcp-brand-low .epcp-item[aria-current="true"]::before{background:var(--epcp-text)}
.epcp-page.epcp-brand-low .epcp-navBtn[aria-current="page"]{box-shadow:inset 2px 0 0 var(--epcp-text)}
.epcp-page.epcp-brand-low .epcp-msg.isMine .epcp-msgWho{color:var(--epcp-text);text-decoration:underline;text-underline-offset:3px}
.epcp-page.epcp-brand-low .epcp-msgMe{color:var(--epcp-text)}

/* 用 aria-pressed 表达筛选选中，不用实心主按钮 */
.epcp-btn[aria-pressed="true"]{background:var(--epcp-brand-soft);border-color:transparent;color:var(--epcp-brand);font-weight:600}
.epcp-btn[aria-pressed="true"]:hover:not(:disabled){background:var(--epcp-brand-soft)}
.epcp-page.epcp-brand-low .epcp-btn[aria-pressed="true"]{background:var(--epcp-subtle-strong);color:var(--epcp-text);box-shadow:inset 0 0 0 1px var(--epcp-border)}
/* ---------- 事项工作台（2026-12-01 重设计） ---------- */
.epcp-msgRows{display:flex;flex-direction:column;gap:6px}
.epcp-msgRow{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:6px;background:var(--epcp-subtle)}
.epcp-msgRow.is-mine{background:var(--epcp-brand-soft)}
.epcp-msgRowHead{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;font-size:12px;line-height:18px;color:var(--epcp-text-3)}
.epcp-msgRowFrom{font-weight:600;color:var(--epcp-text-2);font-size:13px;line-height:20px}
.epcp-msgRow .epcp-msgText{margin-top:0}
.epcp-item[aria-current="true"]{background:var(--epcp-brand-soft);border-color:var(--epcp-brand-soft)}
.epcp-item[aria-current="true"]::before{content:"";position:absolute;left:0;top:8px;bottom:8px;width:2px;border-radius:2px;background:var(--epcp-brand)}
.epcp-itemCard{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:stretch;border-radius:6px}
.epcp-itemCard + .epcp-itemCard{margin-top:0;border-top:1px solid var(--epcp-border);border-radius:0}
.epcp-itemCard:hover{background:var(--epcp-subtle)}
.epcp-itemCard.is-selected{background:var(--epcp-brand-soft)}
.epcp-itemQuick{display:flex;align-items:center;padding:0 8px 0 0}
.epcp-itemQuick .epcp-btn{white-space:nowrap}
.epcp-sourceFilter .epcp-seg{display:flex;width:100%}
.epcp-sourceFilter .epcp-segBtn{flex:1;justify-content:center;padding:0 8px}
.epcp-undoBar{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;margin:2px 2px 8px;border:1px solid var(--epcp-border);
  border-left:3px solid var(--epcp-success);border-radius:6px;background:var(--epcp-subtle)}
.epcp-undoText{flex:1;min-width:0;font-size:12px;line-height:18px;color:var(--epcp-text-2)}
.epcp-undoTitle{font-size:13px;line-height:20px;font-weight:600;color:var(--epcp-text)}
.epcp-undoError{margin-top:2px;color:var(--epcp-danger)}
.epcp-itemTitle{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;overflow:hidden}
.epcp-reply{display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid var(--epcp-border);border-radius:8px;background:var(--epcp-subtle)}
.epcp-replyInput{min-height:120px;font-size:14px;line-height:22px;background:var(--epcp-surface)}
.epcp-replyFoot{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.epcp-meta.is-warn{color:var(--epcp-warning)}
.epcp-diag{border-top:1px solid var(--epcp-border);padding-top:8px}
.epcp-diagToggle{display:flex;flex-wrap:wrap;align-items:center;gap:8px;width:100%;padding:8px;border:0;border-radius:6px;background:transparent;color:var(--epcp-text-2);font-size:13px;line-height:20px;cursor:pointer;text-align:left}
.epcp-diagToggle:hover{background:var(--epcp-subtle)}
.epcp-diagToggle:focus-visible{outline:2px solid var(--epcp-brand);outline-offset:2px}
.epcp-diagBody{display:flex;flex-direction:column;gap:10px;padding:8px 10px 4px}
.epcp-diagList{margin:0;padding-left:18px;font-size:13px;line-height:21px;color:var(--epcp-text-2)}
.epcp-evidenceItem{width:100%;text-align:left;border:1px solid transparent;border-radius:6px;background:transparent;cursor:pointer;padding:8px 10px}
.epcp-evidenceItem:hover{background:var(--epcp-subtle)}
.epcp-evidenceItem:focus-visible{outline:2px solid var(--epcp-brand);outline-offset:2px}
.epcp-receipt{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
/* 排查时间线：轮次卡片逐条淡入，进行中的轮次呼吸提示 */
.epcp-investTurn{position:relative;padding-left:14px;border-left:2px solid var(--epcp-border);
  animation:epcpTurnIn .28s ease-out both}
.epcp-investTurn.is-concluded{border-left-color:var(--epcp-success)}
.epcp-investTurn.is-need{border-left-color:var(--epcp-warning)}
.epcp-investTurn.is-live{border-left-color:var(--epcp-brand)}
.epcp-investTurn::before{content:'';position:absolute;left:-5px;top:8px;width:8px;height:8px;border-radius:50%;
  background:var(--epcp-border)}
.epcp-investTurn.is-concluded::before{background:var(--epcp-success)}
.epcp-investTurn.is-need::before{background:var(--epcp-warning)}
.epcp-investTurn.is-live::before{background:var(--epcp-brand);animation:epcpPulse 1.4s ease-in-out infinite}
@keyframes epcpTurnIn{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
@keyframes epcpPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.8)}}
.epcp-investConclusion{display:flex;flex-direction:column;gap:6px;padding:12px;border-radius:8px;
  border:1px solid var(--epcp-border);border-left:3px solid var(--epcp-success);background:var(--epcp-subtle);
  animation:epcpTurnIn .3s ease-out both}
.epcp-investConclusion .epcp-conclusionLabel{font-size:12px;line-height:18px;color:var(--epcp-text-3);font-weight:600}
.epcp-investConclusion .epcp-conclusionValue{font-size:13px;line-height:21px;color:var(--epcp-text)}
@media (prefers-reduced-motion: reduce){
  .epcp-investTurn,.epcp-investConclusion{animation:none}
  .epcp-investTurn.is-live::before{animation:none}
}
.epcp-w-sm .epcp-msgRow{padding:8px}
`;

    // ---------- 基础组件 ----------
    function Spinner(props) {
      const size = props.size || 14;
      return h('span', { className: 'epcp-spinner', style: { width: size + 'px', height: size + 'px' }, role: 'img', 'aria-label': props.label || '正在加载' });
    }

    function Button(props) {
      const cls = ['epcp-btn'];
      if (props.variant === 'primary') cls.push('is-primary');
      if (props.variant === 'danger') cls.push('is-danger');
      if (props.variant === 'ghost') cls.push('is-ghost');
      if (props.size === 'sm') cls.push('is-sm');
      if (props.block) cls.push('is-block');
      const loading = Boolean(props.loading);
      const label = loading && props.busyText ? props.busyText : props.children;
      return h('button', {
        type: 'button',
        className: cls.join(' '),
        disabled: Boolean(props.disabled) || loading,
        onClick: props.onClick,
        title: props.title,
        'aria-label': props['aria-label'],
        'aria-busy': loading ? 'true' : undefined,
        'aria-pressed': props.pressed === undefined ? undefined : (props.pressed ? 'true' : 'false'),
        ref: props.buttonRef
      },
        loading ? h(Spinner, { size: props.size === 'sm' ? 12 : 14 }) : (props.icon ? h(Icon, { name: props.icon, size: props.size === 'sm' ? 14 : 16 }) : null),
        label ? h('span', null, label) : null
      );
    }

    function IconButton(props) {
      const cls = ['epcp-iconBtn'];
      if (props.active) cls.push('is-active');
      if (props.size === 'sm') cls.push('is-sm');
      return h('button', {
        type: 'button',
        className: cls.join(' '),
        onClick: props.onClick,
        disabled: props.disabled,
        title: props.label,
        'aria-label': props.label,
        'aria-pressed': props.pressed === undefined ? undefined : (props.pressed ? 'true' : 'false')
      }, h(Icon, { name: props.icon, size: props.iconSize || 16 }));
    }

    function Segmented(props) {
      return h('div', { className: 'epcp-seg', role: 'group', 'aria-label': props.label },
        (props.options || []).map((option) => h('button', {
          key: option.value,
          type: 'button',
          className: 'epcp-segBtn',
          'aria-pressed': props.value === option.value ? 'true' : 'false',
          onClick: () => props.onChange(option.value)
        },
          option.icon ? h(Icon, { name: option.icon, size: 14 }) : null,
          h('span', null, option.label),
          option.count !== undefined && option.count !== null ? h('span', { className: 'epcp-segCount' }, option.count) : null
        ))
      );
    }

    function Field(props) {
      const idRef = useRef('epcp-field-' + Math.random().toString(36).slice(2, 8));
      const id = props.id || idRef.current;
      return h('label', { className: 'epcp-field', htmlFor: id },
        props.label ? h('span', { className: 'epcp-fieldLabel' }, props.label, props.required ? h('span', { className: 'epcp-req', 'aria-hidden': 'true' }, '*') : null) : null,
        h('span', { id: id }, props.children),
        props.hint ? h('span', { className: 'epcp-fieldHint' }, props.hint) : null,
        props.error ? h('span', { className: 'epcp-fieldError' }, props.error) : null
      );
    }

    function Badge(props) {
      const cls = ['epcp-badge'];
      if (props.tone && props.tone !== 'neutral') cls.push('is-' + props.tone);
      return h('span', { className: cls.join(' ') },
        props.icon ? h(Icon, { name: props.icon, size: 12 }) : null,
        props.children
      );
    }

    function InlineAlert(props) {
      const tone = props.tone || 'info';
      const iconName = tone === 'success' ? 'check' : tone === 'warning' ? 'alert' : tone === 'error' ? 'error' : 'info';
      return h('div', { className: 'epcp-alert is-' + tone, role: tone === 'error' ? 'alert' : 'status' },
        h('span', { className: 'epcp-alertIcon' }, h(Icon, { name: iconName, size: 16 })),
        h('div', { className: 'epcp-alertBody' },
          props.title ? h('div', { className: 'epcp-alertTitle' }, props.title) : null,
          props.children ? h('div', null, props.children) : null,
          props.actions ? h('div', { className: 'epcp-alertActions' }, props.actions) : null
        )
      );
    }

    function EmptyState(props) {
      return h('div', { className: 'epcp-empty' },
        h('span', { className: 'epcp-emptyIcon' }, h(Icon, { name: props.icon || 'chat', size: 24 })),
        props.title ? h('div', { className: 'epcp-emptyTitle' }, props.title) : null,
        props.description ? h('div', { className: 'epcp-emptyDesc' }, props.description) : null,
        props.action ? h('div', { className: 'epcp-emptyAction' }, props.action) : null
      );
    }

    function Skeleton(props) {
      const rows = props.rows || 3;
      return h('div', { className: 'epcp-boundary', 'aria-hidden': 'true' },
        Array.from({ length: rows }).map((_, index) => h('div', {
          key: index,
          className: 'epcp-skel' + (index === 0 ? ' is-title' : index === rows - 1 ? ' is-short' : '')
        })),
        h('span', { className: 'epcp-srOnly' }, props.label || '正在加载')
      );
    }

    function DescriptionList(props) {
      return h('dl', { className: 'epcp-dl' },
        (props.items || []).map((item, index) => h('div', { key: item.label + index, className: 'epcp-dlItem' },
          h('dt', { className: 'epcp-dlLabel' }, item.label),
          h('dd', { className: 'epcp-dlValue' }, item.value === undefined || item.value === null || item.value === '' ? '—' : item.value)
        ))
      );
    }

    /** 模态对话框：焦点进入、Tab 循环、Esc 只关自己、关闭后回焦点。 */
    function Modal(props) {
      const dialogRef = useRef(null);
      const titleIdRef = useRef('epcp-modal-title-' + Math.random().toString(36).slice(2, 8));
      const closeRef = useLatestRef(props.onClose);
      useEffect(() => {
        const previous = document.activeElement;
        const node = dialogRef.current;
        const focusables = () => (node ? Array.from(node.querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')).filter((el) => !el.disabled && el.offsetParent !== null) : []);
        const initial = props.initialFocusRef && props.initialFocusRef.current ? props.initialFocusRef.current : focusables()[0];
        if (initial && typeof initial.focus === 'function') initial.focus();
        else if (node) node.focus();
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeRef.current();
            return;
          }
          if (event.key !== 'Tab') return;
          const list = focusables();
          if (!list.length) return;
          const first = list[0];
          const last = list[list.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        };
        document.addEventListener('keydown', onKey, true);
        return () => {
          document.removeEventListener('keydown', onKey, true);
          try {
            if (previous && typeof previous.focus === 'function' && document.contains(previous)) previous.focus();
          } catch {
            /* 触发元素可能已被卸载 */
          }
        };
        // 只在挂载时绑定；onClose 通过 ref 读取最新值
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      const sizeClass = props.size === 'wide' ? ' is-wide' : props.size === 'narrow' ? ' is-narrow' : '';
      return h('div', {
        className: 'epcp-overlay',
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) props.onClose();
        }
      },
        h('div', {
          className: 'epcp-modal' + sizeClass,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleIdRef.current,
          tabIndex: -1,
          ref: dialogRef
        },
          h('div', { className: 'epcp-modalHead' },
            h('div', { className: 'epcp-grow' },
              h('h2', { className: 'epcp-modalTitle', id: titleIdRef.current }, props.title),
              props.description ? h('p', { className: 'epcp-modalDesc' }, props.description) : null
            ),
            h(IconButton, { icon: 'close', label: '关闭对话框', onClick: props.onClose })
          ),
          h('div', { className: 'epcp-modalBody' }, props.children),
          props.footer ? h('div', { className: 'epcp-modalFoot' }, props.footer) : null
        )
      );
    }

    function Toast(props) {
      const toast = props.toast;
      if (!toast) return null;
      const tone = toast.tone === 'error' ? 'is-error' : toast.tone === 'success' ? 'is-success' : toast.tone === 'warning' ? 'is-warning' : '';
      return h('div', { className: 'epcp-toast ' + tone, role: 'status', 'aria-live': 'polite' },
        h(Icon, { name: toast.tone === 'error' ? 'error' : toast.tone === 'success' ? 'check' : 'info', size: 16 }),
        h('span', { className: 'epcp-toastText' }, toast.text),
        toast.action ? h(Button, { size: 'sm', variant: 'ghost', onClick: toast.action.onClick }, toast.action.label) : null,
        h(IconButton, { icon: 'close', label: '关闭提示', size: 'sm', onClick: props.onDismiss })
      );
    }

    /** 状态边界：加载骨架 / 错误重试 / 空态 三选一。 */
    function StateBoundary(props) {
      if (props.loading && !props.hasData) {
        return h('div', { className: 'epcp-boundary', role: 'status' },
          h(Skeleton, { rows: props.skeletonRows || 4, label: props.loadingLabel || '正在读取数据…' })
        );
      }
      if (props.error) {
        return h('div', { className: 'epcp-boundary' },
          h(InlineAlert, {
            tone: 'error',
            title: props.errorTitle || '加载失败',
            actions: props.onRetry ? h(Button, { size: 'sm', onClick: props.onRetry, icon: 'sync' }, '重试') : null
          }, props.error),
          props.children
        );
      }
      return props.children || null;
    }

    function Placeholder(props) {
      return h('div', { className: 'epcp-placeholder' },
        h(Icon, { name: props.icon || 'chat', size: 28 }),
        h('div', null, props.children)
      );
    }

    // ======================================================================
    // 工作模块：数据控制（待办 / 消息）
    // ======================================================================
    const RANGE_PRESETS = [
      { key: 'today', label: '今天', days: 0 },
      { key: '3d', label: '近 3 天', days: 2 },
      { key: '7d', label: '近 7 天', days: 6 }
    ];
    const TODO_STATUS_OPTIONS = [
      { value: 'open', label: '未完成' },
      { value: 'new', label: '新待办' },
      { value: 'in_progress', label: '办理中' },
      { value: 'replied', label: '已回复' },
      { value: 'dismissed', label: '已忽略' },
      { value: 'all', label: '全部' }
    ];
    const PRIORITY_OPTIONS = [
      { value: 'all', label: '全部优先级' },
      { value: 'high', label: '高优先级' },
      { value: 'normal', label: '普通' },
      { value: 'low', label: '低优先级' }
    ];
    const DISMISS_REASONS = ['已处理', '不相关', '已在别处跟进', '误判', '暂不处理'];
    const DISMISS_DAYS = [
      { value: 1, label: '24 小时' },
      { value: 7, label: '7 天' },
      { value: 0, label: '永久（长期生效）' }
    ];

    /** 工作模块的数据与操作：筛选、待办、会话卡片、摘要、导出都集中在这里，切换视图不丢。 */
    function useWorkData(options) {
      const app = options.app;
      const activeView = options.activeView;
      const [todoFilter, setTodoFilter] = useState({ status: 'open', priority: 'all', project: 'all', keyword: '' });
      const [todos, setTodos] = useState([]);
      const [todosLoading, setTodosLoading] = useState(false);
      const [todosError, setTodosError] = useState('');
      const [todoOp, setTodoOp] = useState({ scanning: false, dismissing: '', restoring: '' });
      const [selectedTodoId, setSelectedTodoId] = useState('');

      const [msgFilter, setMsgFilter] = useState({
        preset: '7d',
        from: today(-6),
        to: today(0),
        keyword: '',
        type: 'all',
        project: 'all',
        onlyMine: false,
        unreadOnly: false
      });
      const [cards, setCards] = useState([]);
      const [cardsLoading, setCardsLoading] = useState(false);
      const [cardsError, setCardsError] = useState('');
      const [cardsLoadedAt, setCardsLoadedAt] = useState(0);
      const [msgOp, setMsgOp] = useState({ refreshing: false, summarizing: false, exporting: false });
      const [summaries, setSummaries] = useState({});
      const [selectedConversationId, setSelectedConversationId] = useState('');
      const [refreshKey, setRefreshKey] = useState(0);

      const bumpRefresh = useCallback(() => setRefreshKey((value) => value + 1), []);
      const todosGuard = useRef(null);
      const cardsGuard = useRef(null);
      if (!todosGuard.current) todosGuard.current = createLatestGuard();
      if (!cardsGuard.current) cardsGuard.current = createLatestGuard();
      const todosRef = useRef(todos);
      todosRef.current = todos;
      const cardsRef = useRef(cards);
      cardsRef.current = cards;

      const notify = app.notify;

      const rangeMs = useCallback(() => ({
        from: new Date(msgFilter.from + 'T00:00:00').getTime(),
        to: new Date(msgFilter.to + 'T23:59:59').getTime()
      }), [msgFilter.from, msgFilter.to]);

      const buildFilter = useCallback(() => {
        const range = rangeMs();
        return {
          from: range.from,
          to: range.to,
          type: msgFilter.type === 'all' ? undefined : Number(msgFilter.type),
          project: msgFilter.project === 'all' ? undefined : msgFilter.project,
          keyword: msgFilter.keyword.trim() || undefined,
          onlyMine: Boolean(msgFilter.onlyMine),
          unreadOnly: Boolean(msgFilter.unreadOnly)
        };
      }, [rangeMs, msgFilter.type, msgFilter.project, msgFilter.keyword, msgFilter.onlyMine, msgFilter.unreadOnly]);

      const loadTodos = useCallback(async (silent) => {
        const accept = todosGuard.current();
        if (!todosRef.current.length && !silent) setTodosLoading(true);
        try {
          const data = await call('listTodos', {
            status: todoFilter.status,
            priority: todoFilter.priority,
            project: todoFilter.project
          });
          if (!accept()) return;
          setTodos(Array.isArray(data) ? data : []);
          setTodosError('');
        } catch (error) {
          if (accept()) setTodosError(errorText(error));
        } finally {
          if (accept()) setTodosLoading(false);
        }
      }, [todoFilter.status, todoFilter.priority, todoFilter.project, refreshKey]);

      const loadCards = useCallback(async (silent) => {
        const accept = cardsGuard.current();
        if (!cardsRef.current.length && !silent) setCardsLoading(true);
        setMsgOp((prev) => Object.assign({}, prev, { refreshing: true }));
        try {
          const data = await call('listConversations', buildFilter());
          if (!accept()) return;
          setCards(Array.isArray(data) ? data : []);
          setCardsError('');
          setCardsLoadedAt(Date.now());
        } catch (error) {
          if (accept()) setCardsError(errorText(error));
        } finally {
          if (accept()) {
            setCardsLoading(false);
            setMsgOp((prev) => Object.assign({}, prev, { refreshing: false }));
          }
        }
      }, [buildFilter, refreshKey]);

      useEffect(() => {
        if (activeView !== 'todos') return;
        loadTodos();
      }, [loadTodos, activeView]);

      useEffect(() => {
        if (activeView !== 'messages') return;
        const timer = setTimeout(() => loadCards(), msgFilter.keyword ? 400 : 0);
        return () => clearTimeout(timer);
      }, [loadCards, activeView, msgFilter.keyword]);

      const scanTodos = useCallback(async () => {
        setTodoOp((prev) => Object.assign({}, prev, { scanning: true }));
        try {
          const result = await call('scanTodos', { force: true, immediate: true });
          if (result && result.skipped) {
            notify({ tone: 'warning', text: '已有一轮扫描在进行，稍后自动刷新' });
          } else {
            const created = Number((result && result.created) || 0);
            const candidates = Number((result && result.candidates) || 0);
            notify({
              tone: created ? 'success' : 'info',
              text: created
                ? '扫描完成：新增 ' + created + ' 条待办（新登记 ' + candidates + ' 条消息）'
                : '扫描完成：本次没有新的待办（新登记 ' + candidates + ' 条消息）'
            });
          }
          await loadTodos(true);
          app.refreshStatus();
        } catch (error) {
          notify({ tone: 'error', text: '扫描失败：' + errorText(error) });
        } finally {
          setTodoOp((prev) => Object.assign({}, prev, { scanning: false }));
        }
      }, [notify, loadTodos, app]);

      const restoreTodo = useCallback(async (todo) => {
        setTodoOp((prev) => Object.assign({}, prev, { restoring: todo.id }));
        try {
          await call('restoreTodo', { todoId: todo.id });
          notify({ tone: 'success', text: '已恢复待办：「' + excerpt(todo.title, 24) + '」' });
          await loadTodos(true);
          app.refreshStatus();
        } catch (error) {
          notify({ tone: 'error', text: '恢复失败：' + errorText(error) });
        } finally {
          setTodoOp((prev) => Object.assign({}, prev, { restoring: '' }));
        }
      }, [notify, loadTodos, app]);

      /** 忽略整个会话：由忽略确认对话框调用，返回是否成功。 */
      const dismissTodo = useCallback(async (todo, params) => {
        setTodoOp((prev) => Object.assign({}, prev, { dismissing: todo.id }));
        try {
          await call('dismissTodo', {
            todoId: todo.id,
            scope: 'conversation',
            days: Number(params.days),
            reason: params.reason
          });
          notify({ tone: 'success', text: '已忽略整个会话，可在「忽略规则」里恢复提醒' });
          await loadTodos(true);
          app.refreshStatus();
          return true;
        } catch (error) {
          notify({ tone: 'error', text: '忽略失败：' + errorText(error) });
          return false;
        } finally {
          setTodoOp((prev) => Object.assign({}, prev, { dismissing: '' }));
        }
      }, [notify, loadTodos, app]);

      const summarize = useCallback(async () => {
        if (!cardsRef.current.length) return;
        setMsgOp((prev) => Object.assign({}, prev, { summarizing: true }));
        try {
          const picked = cardsRef.current.slice(0, 20);
          const list = await call('summarizeConversations', {
            cards: picked.map((card) => ({ conversationId: card.conversationId, title: card.title, messageCount: card.messageCount })),
            limit: 20
          });
          const next = {};
          for (const item of list || []) next[item.conversationId] = item.summary;
          setSummaries((prev) => Object.assign({}, prev, next));
          notify({ tone: 'success', text: '已为 ' + Object.keys(next).length + ' 个会话更新摘要（只处理列表前 20 个）' });
        } catch (error) {
          notify({ tone: 'error', text: '生成摘要失败：' + errorText(error) });
        } finally {
          setMsgOp((prev) => Object.assign({}, prev, { summarizing: false }));
        }
      }, [notify]);

      const exportMessages = useCallback(async (format) => {
        setMsgOp((prev) => Object.assign({}, prev, { exporting: true }));
        try {
          const result = await call('exportMessages', Object.assign(buildFilter(), { format }));
          if (!result) return false;
          if (result.kind === 'file') {
            notify({ tone: 'success', text: '已导出到 ' + result.path });
          } else if (result.kind === 'markdown') {
            downloadText('聊天整理_' + msgFilter.from + '_' + msgFilter.to + '.md', result.data, 'text/markdown');
            notify({ tone: 'success', text: '已下载 Markdown 文件' });
          } else {
            downloadText('聊天整理_' + msgFilter.from + '_' + msgFilter.to + '.json', JSON.stringify(result.data, null, 2), 'application/json');
            notify({ tone: 'success', text: '已下载 JSON 文件' });
          }
          return true;
        } catch (error) {
          notify({ tone: 'error', text: '导出失败：' + errorText(error) });
          return false;
        } finally {
          setMsgOp((prev) => Object.assign({}, prev, { exporting: false }));
        }
      }, [buildFilter, notify, msgFilter.from, msgFilter.to]);

      const applyPreset = useCallback((key) => {
        const item = RANGE_PRESETS.find((entry) => entry.key === key);
        setMsgFilter((prev) => Object.assign({}, prev, {
          preset: key,
          from: item ? today(-item.days) : prev.from,
          to: item ? today(0) : prev.to
        }));
      }, []);

      const filteredTodos = useMemo(() => {
        const keyword = todoFilter.keyword.trim().toLowerCase();
        if (!keyword) return todos;
        return todos.filter((todo) => {
          const haystack = [todo.title, todo.summary, todo.conversationTitle, todo.ask].join(' ').toLowerCase();
          return haystack.indexOf(keyword) >= 0;
        });
      }, [todos, todoFilter.keyword]);

      const selectedTodo = useMemo(() => {
        if (!filteredTodos.length) return null;
        return filteredTodos.find((todo) => todo.id === selectedTodoId) || filteredTodos[0];
      }, [filteredTodos, selectedTodoId]);

      const selectedConversation = useMemo(() => {
        if (!cards.length) return null;
        return cards.find((card) => card.conversationId === selectedConversationId) || cards[0];
      }, [cards, selectedConversationId]);

      return {
        todoFilter: todoFilter, setTodoFilter: setTodoFilter,
        todos: filteredTodos, todosAll: todos, todosLoading: todosLoading, todosError: todosError, todoOp: todoOp,
        selectedTodo: selectedTodo, selectedTodoId: selectedTodoId, setSelectedTodoId: setSelectedTodoId,
        loadTodos: loadTodos, scanTodos: scanTodos, dismissTodo: dismissTodo, restoreTodo: restoreTodo,
        msgFilter: msgFilter, setMsgFilter: setMsgFilter, applyPreset: applyPreset, rangeMs: rangeMs, buildFilter: buildFilter,
        cards: cards, cardsLoading: cardsLoading, cardsError: cardsError, cardsLoadedAt: cardsLoadedAt,
        msgOp: msgOp, summaries: summaries,
        selectedConversation: selectedConversation, setSelectedConversationId: setSelectedConversationId,
        loadCards: loadCards, summarize: summarize, exportMessages: exportMessages,
        refreshKey: refreshKey, bumpRefresh: bumpRefresh
      };
    }

    // ======================================================================
    // 事项工作台（2026-12-01 重设计）：数据层
    //
    // 一个待办 = 一件需要我推进的事。队列只做选中，办理全部在右侧原位完成。
    // ======================================================================
    const ITEM_STATUS = {
      open: { label: '待处理', tone: 'brand' },
      waiting: { label: '等待对方', tone: 'warning' },
      snoozed: { label: '稍后', tone: 'neutral' },
      expired: { label: '已过期', tone: 'neutral' },
      done: { label: '已完成', tone: 'success' },
      dismissed: { label: '已忽略', tone: 'neutral' },
      merged: { label: '已合并', tone: 'neutral' }
    };
    const WORK_TABS = [
      { value: 'open', label: '待处理' },
      { value: 'waiting', label: '等待' },
      { value: 'snoozed', label: '稍后' },
      { value: 'attention', label: '关注' }
    ];
    const SOURCE_TYPE_OPTIONS = [
      { value: 'all', label: '全部', icon: 'filter' },
      { value: '1', label: '私聊', icon: 'user' },
      { value: '3', label: '群组', icon: 'chat' }
    ];
    const REPLY_LIMIT = { answer: 200, followup: 80, manual: 200, legacy: 200 };
    /** 消息与事项的关系，迁移来的旧卡会把整段上下文标成 context。 */
    const RELATION_LABEL = { source: '来源', supplement: '补充', reply: '我的回复', resolve: '解决', context: '上下文' };

    function itemStatusMeta(value) {
      return ITEM_STATUS[value] || ITEM_STATUS.open;
    }
    /** 分类只读取真实会话类型，不再展示“私聊待回”等推测性责任标签。 */
    function conversationKindLabel(item) {
      return Number(item && item.conversationType) === 3 ? '群组' : '私聊';
    }
    /** 等了多少时间：主队列最关心这个，比创建时间更有用。 */
    function waitText(item) {
      if (!item) return '';
      const minutes = Number(item.waitingMinutes || 0);
      if (minutes >= 60 * 24) return '等待 ' + Math.round(minutes / 60 / 24) + ' 天';
      if (minutes >= 60) return '等待 ' + Math.round(minutes / 60) + ' 小时';
      if (minutes > 0) return '等待 ' + minutes + ' 分钟';
      return relTime(item.lastActivityAt);
    }
    function replyLimitOf(mode) {
      return REPLY_LIMIT[mode] || REPLY_LIMIT.answer;
    }
    function replyIdle(state) {
      return !state || !state.dirty;
    }

    function useWorkbench(options) {
      const app = options.app;
      const active = options.active;
      const [tab, setTab] = useState('open');
      const [keyword, setKeyword] = useState('');
      const [sort, setSort] = useState('queue');
      const [sourceType, setSourceType] = useState('all');
      const [list, setList] = useState([]);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [counts, setCounts] = useState({ open: 0, waiting: 0, snoozed: 0, expired: 0, done: 0 });
      const [selectedId, setSelectedId] = useState('');
      const [detail, setDetail] = useState({ id: '', todo: null, messages: [], events: [], draft: null, loading: false, error: '' });
      const [reply, setReply] = useState({ todoId: '', draftId: '', text: '', base: '', dirty: false, savedAt: 0, stale: false });
      const [op, setOp] = useState({ analyzing: false, saving: false, sending: false, busyId: '', scanning: false, investigating: false, resolving: false });
      const [receipt, setReceipt] = useState(null);
      const [sendIssue, setSendIssue] = useState(null);
      const [diagOpen, setDiagOpen] = useState(false);
      const [timelineOpen, setTimelineOpen] = useState(false);
      const [attention, setAttention] = useState([]);
      const [dismissal, setDismissal] = useState(null);
      const [closedDraft, setClosedDraft] = useState({ todoId: '', draftId: '' });

      const listGuard = useRef(null);
      if (!listGuard.current) listGuard.current = createLatestGuard();
      const detailGuard = useRef(null);
      if (!detailGuard.current) detailGuard.current = createLatestGuard();
      const listRef = useRef(list);
      listRef.current = list;
      const replyRef = useRef(reply);
      replyRef.current = reply;
      const detailRef = useRef(detail);
      detailRef.current = detail;
      const closedRef = useRef(closedDraft);
      closedRef.current = closedDraft;
      const notify = app.notify;

      const refreshCounts = useCallback(async () => {
        try {
          const data = await call('todoCounts');
          if (data) setCounts(data);
        } catch {
          /* 计数失败不影响主体 */
        }
      }, []);

      const loadList = useCallback(async (silent) => {
        const accept = listGuard.current();
        if (!silent && !listRef.current.length) setLoading(true);
        try {
          if (tab === 'attention') {
            const data = await call('attention', { days: 3 });
            if (!accept()) return;
            setAttention(Array.isArray(data) ? data : []);
            setError('');
            return;
          }
          const data = await call('listTodos', {
            status: tab,
            keyword: keyword.trim(),
            sort: sort,
            conversationType: sourceType === 'all' ? undefined : Number(sourceType)
          });
          if (!accept()) return;
          setList(Array.isArray(data) ? data : []);
          setError('');
        } catch (caught) {
          if (accept()) setError(errorText(caught));
        } finally {
          if (accept()) setLoading(false);
        }
      }, [tab, keyword, sort, sourceType]);

      const loadDetail = useCallback(async (id) => {
        if (!id) return;
        const accept = detailGuard.current();
        setDetail((prev) => (prev.id === id
          ? Object.assign({}, prev, { loading: true, error: '' })
          : { id: id, todo: null, messages: [], events: [], draft: null, investigation: null, loading: true, error: '' }));
        try {
          const data = await call('openTodo', { todoId: id });
          if (!accept()) return;
          setDetail({
            id: id,
            todo: (data && data.todo) || null,
            messages: (data && data.messages) || [],
            events: (data && data.events) || [],
            caseId: (data && data.caseId) || '',
            draft: (data && data.draft && !(closedRef.current.todoId === id && closedRef.current.draftId === data.draft.id)) ? data.draft : null,
            investigation: (data && data.investigation) || null,
            keyMessages: (data && data.keyMessages) || [],
            loading: false,
            error: ''
          });
        } catch (caught) {
          if (accept()) setDetail((prev) => Object.assign({}, prev, { loading: false, error: errorText(caught) }));
        }
      }, []);

      const select = useCallback((id) => {
        setClosedDraft({ todoId: '', draftId: '' });
        setSelectedId(id);
        setReceipt(null);
        setSendIssue(null);
        setDiagOpen(false);
        setTimelineOpen(false);
      }, []);

      // 列表变化时保持选中：优先保留当前项，否则选第一条
      useEffect(() => {
        if (tab === 'attention') return;
        if (!list.length) {
          if (selectedId) setSelectedId('');
          return;
        }
        if (!list.some((item) => item.id === selectedId)) setSelectedId(list[0].id);
      }, [list, tab, selectedId]);

      // 输入关键词时防抖，避免每敲一个字就打一次库
      useEffect(() => {
        if (!active) return undefined;
        const timer = setTimeout(() => loadList(), keyword.trim() ? 400 : 0);
        return () => clearTimeout(timer);
      }, [loadList, active, keyword]);

      useEffect(() => {
        if (!active) return;
        refreshCounts();
      }, [active, refreshCounts, tab]);

      useEffect(() => {
        if (!active || !selectedId) return;
        loadDetail(selectedId);
      }, [active, selectedId, loadDetail]);

      // 详情回到本地编辑态：未保存的人工修改不被服务端文本覆盖
      useEffect(() => {
        const todo = detail.todo;
        if (!todo) return;
        const draft = detail.draft;
        const text = draft ? String(draft.replyText || '') : '';
        const stale = Boolean(draft && todo.version && draft.basedOnVersion && Number(draft.basedOnVersion) !== Number(todo.version));
        setReply((prev) => {
          if (prev.todoId === todo.id && prev.dirty) {
            return Object.assign({}, prev, { stale: stale });
          }
          return {
            todoId: todo.id,
            draftId: draft ? draft.id : '',
            text: text,
            base: text,
            dirty: false,
            savedAt: draft ? Number(draft.createdAt) || 0 : 0,
            stale: stale
          };
        });
      }, [detail.id, detail.draft, detail.todo]);

      const refreshAll = useCallback(async () => {
        await loadList(true);
        await refreshCounts();
        app.refreshStatus();
      }, [loadList, refreshCounts, app]);

      /** 扫描：消费增量队列，不再重扫全部历史。 */
      const scan = useCallback(async () => {
        setOp((prev) => Object.assign({}, prev, { scanning: true }));
        try {
          const result = await call('scanTodos', { immediate: true });
          if (result && result.skipped) {
            notify({ tone: 'warning', text: '已有一轮分析在进行，稍后自动刷新' });
          } else {
            const created = Number((result && result.created) || 0);
            const merged = Number((result && result.merged) || 0);
            const attentionCount = Number((result && result.attention) || 0);
            notify({
              tone: created ? 'success' : 'info',
              text: '分析完成：新建 ' + created + '、并入 ' + merged + '、关注摘要 +' + attentionCount
                + (result && result.expired ? '、过期 ' + result.expired : '')
            });
          }
          await refreshAll();
          if (selectedId) await loadDetail(selectedId);
        } catch (caught) {
          notify({ tone: 'error', text: '分析失败：' + errorText(caught) });
        } finally {
          setOp((prev) => Object.assign({}, prev, { scanning: false }));
        }
      }, [notify, refreshAll, selectedId, loadDetail]);

      /** 办理：在原事项上生成回复，不跳页。 */
      const analyze = useCallback(async (mode) => {
        const todo = detailRef.current.todo;
        if (!todo) return null;
        setClosedDraft({ todoId: '', draftId: '' });
        setOp((prev) => Object.assign({}, prev, { analyzing: true }));
        setSendIssue(null);
        try {
          const data = await call('analyzeTodo', { todoId: todo.id, mode: mode || 'answer' });
          await loadDetail(todo.id);
          await loadList(true);
          await refreshCounts();
          notify({ tone: 'success', text: mode === 'followup' ? '已生成追问草稿' : '已生成回复草稿，可直接编辑后发送' });
          return data;
        } catch (caught) {
          notify({ tone: 'error', text: '生成回复失败：' + errorText(caught) });
          return null;
        } finally {
          setOp((prev) => Object.assign({}, prev, { analyzing: false }));
        }
      }, [loadDetail, loadList, refreshCounts, notify]);

      /** 人工起草：不强制经过 AI。 */
      const manual = useCallback(async () => {
        const todo = detailRef.current.todo;
        if (!todo) return;
        setClosedDraft({ todoId: '', draftId: '' });
        setOp((prev) => Object.assign({}, prev, { analyzing: true }));
        try {
          await call('manualDraft', { todoId: todo.id, replyText: '' });
          await loadDetail(todo.id);
          notify({ tone: 'info', text: '已新建人工草稿，直接在右侧输入即可' });
        } catch (caught) {
          notify({ tone: 'error', text: '新建草稿失败：' + errorText(caught) });
        } finally {
          setOp((prev) => Object.assign({}, prev, { analyzing: false }));
        }
      }, [loadDetail, notify]);

      const setReplyText = useCallback((text) => {
        setReply((prev) => Object.assign({}, prev, { text: text, dirty: text !== prev.base }));
      }, []);

      const save = useCallback(async () => {
        const current = replyRef.current;
        const draft = detailRef.current.draft;
        if (!draft || !current.dirty) return { ok: true };
        setOp((prev) => Object.assign({}, prev, { saving: true }));
        try {
          const updated = await call('updateDraft', { draftId: draft.id, replyText: current.text });
          setReply((prev) => Object.assign({}, prev, {
            base: current.text,
            dirty: false,
            savedAt: Date.now(),
            draftId: updated ? updated.id : prev.draftId
          }));
          if (updated) setDetail((prev) => Object.assign({}, prev, { draft: updated }));
          app.setDirty('workbench-draft', false);
          return { ok: true, draft: updated };
        } catch (caught) {
          notify({ tone: 'error', text: '保存失败（尚未外发）：' + errorText(caught) });
          return { ok: false, error: errorText(caught) };
        } finally {
          setOp((prev) => Object.assign({}, prev, { saving: false }));
        }
      }, [app, notify]);

      /** 发送：先保存正文，再带版本校验外发。 */
      const send = useCallback(async (sendOptions) => {
        const current = replyRef.current;
        const item = detailRef.current;
        const draft = item.draft;
        if (!draft) return { ok: false, error: '还没有草稿，先点「办理」或「人工起草」' };
        const opts = sendOptions || {};
        setOp((prev) => Object.assign({}, prev, { sending: true }));
        setSendIssue(null);
        try {
          let draftVersion = Number(draft.version) || 1;
          if (current.dirty) {
            const updated = await call('updateDraft', { draftId: draft.id, replyText: current.text });
            draftVersion = Number(updated && updated.version) || draftVersion;
            setReply((prev) => Object.assign({}, prev, { base: current.text, dirty: false, savedAt: Date.now() }));
          }
          const result = await call('sendDraft', {
            draftId: draft.id,
            confirm: true,
            basedOnVersion: draftVersion,
            acceptStale: Boolean(opts.acceptStale),
            forceLong: Boolean(opts.forceLong)
          });
          if (result && result.ok) {
            const title = item.todo ? item.todo.conversationTitle : '';
            setReceipt({ at: Date.now(), messageUId: result.messageUId || '', title: title, duplicate: Boolean(result.duplicate) });
            setSendIssue(null);
            await loadDetail(item.id);
            await loadList(true);
            await refreshCounts();
            notify({ tone: 'success', text: '已发送到「' + (title || '目标会话') + '」，事项进入等待' });
            return result;
          }
          const issue = { code: result && result.code, message: (result && result.message) || '发送失败' };
          setSendIssue(issue);
          return { ok: false, error: issue.message, code: issue.code };
        } catch (caught) {
          const message = errorText(caught);
          // 抛出来的异常代表结果未知：必须保留人工文本并阻断重试
          setSendIssue({ code: 'UNKNOWN', message: message });
          notify({ tone: 'error', text: '发送结果未知：' + message });
          return { ok: false, error: message, code: 'UNKNOWN' };
        } finally {
          setOp((prev) => Object.assign({}, prev, { sending: false }));
        }
      }, [loadDetail, loadList, refreshCounts, notify]);

      /** 取消：收起草稿编辑区回到办理入口；本地未保存的修改先落库，避免误丢。 */
      const closeDraft = useCallback(async () => {
        const current = detailRef.current;
        if (!current.draft) return;
        if (replyRef.current.dirty) {
          const saved = await save();
          if (saved && saved.ok === false) return;
        }
        setClosedDraft({ todoId: current.id, draftId: current.draft.id });
        setDetail((prev) => Object.assign({}, prev, { draft: null }));
        setReply({ todoId: current.todo ? current.todo.id : '', draftId: '', text: '', base: '', dirty: false, savedAt: 0, stale: false });
        setSendIssue(null);
        setDiagOpen(false);
        if (app.setDirty) app.setDirty('workbench-draft', false);
        notify({ tone: 'info', text: '已收起草稿，回到办理入口；草稿仍保留在服务器上' });
      }, [app, notify, save]);

      const statusAction = useCallback(async (action, payload) => {
        const todo = detailRef.current.todo;
        if (!todo) return;
        setOp((prev) => Object.assign({}, prev, { busyId: todo.id }));
        try {
          if (action === 'snooze') await call('snoozeTodo', { todoId: todo.id, minutes: payload || 60 });
          else if (action === 'complete') await call('completeTodo', { todoId: todo.id });
          else if (action === 'restore') await call('restoreTodo', { todoId: todo.id });
          else if (action === 'dismiss') await call('dismissTodo', Object.assign({ todoId: todo.id }, payload || {}));
          else if (action === 'split') await call('splitTodo', { todoId: todo.id, messageUid: payload });
          const labels = { snooze: '已稍后，到点自动回到待处理', complete: '已标记完成', restore: '已恢复到待处理', dismiss: '已忽略', split: '已拆分为新事项' };
          notify({ tone: 'success', text: labels[action] || '已更新' });
          await loadDetail(todo.id);
          await loadList(true);
          await refreshCounts();
        } catch (caught) {
          notify({ tone: 'error', text: '操作失败：' + errorText(caught) });
        } finally {
          setOp((prev) => Object.assign({}, prev, { busyId: '' }));
        }
      }, [loadDetail, loadList, refreshCounts, notify]);

      // ---- 排查闭环（2026-12-03 设计文档第 3 节） ----

      /** 开始（或重新开始）排查：多轮自动排查直到出结论，结论只落面板。 */
      const startInvestigate = useCallback(async (reset) => {
        const todo = detailRef.current.todo;
        if (!todo) return null;
        setClosedDraft({ todoId: '', draftId: '' });
        setOp((prev) => Object.assign({}, prev, { investigating: true }));
        setSendIssue(null);
        try {
          const view = await call('startInvestigation', { todoId: todo.id, reset: Boolean(reset) });
          await loadDetail(todo.id);
          await loadList(true);
          await refreshCounts();
          const status = view ? view.investStatus : '';
          if (status === 'concluded') notify({ tone: 'success', text: '排查完成：结论已显示在面板，确认后可发送' });
          else if (status === 'awaiting_reply') notify({ tone: 'info', text: '已自动向对方追问，对方回复后会继续排查' });
          else if (status === 'pending_send') notify({ tone: 'info', text: '需要补充信息：追问已生成，请在确认后发送' });
          else if (status === 'stopped') notify({ tone: 'warning', text: '排查已停止，可在详情查看原因或重新排查' });
          return view;
        } catch (caught) {
          notify({ tone: 'error', text: '排查失败：' + errorText(caught) });
          return null;
        } finally {
          setOp((prev) => Object.assign({}, prev, { investigating: false }));
        }
      }, [loadDetail, loadList, refreshCounts, notify]);

      /** 人工中止排查：保留轮次记录。 */
      const stopInvestigate = useCallback(async () => {
        const todo = detailRef.current.todo;
        if (!todo) return;
        try {
          await call('stopInvestigation', { todoId: todo.id });
          await loadDetail(todo.id);
          notify({ tone: 'info', text: '已停止排查，轮次记录保留' });
        } catch (caught) {
          notify({ tone: 'error', text: '停止排查失败：' + errorText(caught) });
        }
      }, [loadDetail, notify]);

      /** 检查是否已解决：根据会话记录复核，达标自动完成移出队列。 */
      const checkResolved = useCallback(async () => {
        const todo = detailRef.current.todo;
        if (!todo) return null;
        setOp((prev) => Object.assign({}, prev, { resolving: true }));
        try {
          const result = await call('reviewResolution', { todoId: todo.id });
          await loadDetail(todo.id);
          await loadList(true);
          await refreshCounts();
          if (result && result.resolved && result.auto) notify({ tone: 'success', text: '对方已确认解决，事项自动完成' + (result.summary ? '：' + result.summary : '') });
          else if (result && result.suspected) notify({ tone: 'warning', text: '疑似已解决（置信度不足），事项保留待确认' });
          else notify({ tone: 'info', text: result && result.summary ? '尚未解决：' + result.summary : '尚未解决' });
          return result;
        } catch (caught) {
          notify({ tone: 'error', text: '复核失败：' + errorText(caught) });
          return null;
        } finally {
          setOp((prev) => Object.assign({}, prev, { resolving: false }));
        }
      }, [loadDetail, loadList, refreshCounts, notify]);

      /** 清除"疑似已解决"标记（用户判定还没解决）。 */
      const clearSuspected = useCallback(async () => {
        const todo = detailRef.current.todo;
        if (!todo) return;
        try {
          await call('clearSuspectedResolved', { todoId: todo.id });
          await loadDetail(todo.id);
          await loadList(true);
          notify({ tone: 'info', text: '已标记为还没解决' });
        } catch (caught) {
          notify({ tone: 'error', text: '操作失败：' + errorText(caught) });
        }
      }, [loadDetail, loadList, notify]);

      /** 批量清存量：扫"会话有新消息的活跃事项"，确认已解决的自动收尾。 */
      const reviewAllResolutions = useCallback(async () => {
        setOp((prev) => Object.assign({}, prev, { resolving: true }));
        try {
          const result = await call('reviewResolutions', { limit: 20 });
          await loadList(true);
          await refreshCounts();
          if (detailRef.current.id) await loadDetail(detailRef.current.id);
          const done = (result && result.resolved) || 0;
          const suspect = (result && result.suspected) || 0;
          const scanned = (result && result.scanned) || 0;
          notify({
            tone: done ? 'success' : 'info',
            text: scanned
              ? '已复核 ' + scanned + ' 项：自动完成 ' + done + ' 项' + (suspect ? '，疑似已解决 ' + suspect + ' 项' : '')
              : '没有需要复核的事项（会话无新消息的事项会自动跳过）'
          });
          return result;
        } catch (caught) {
          notify({ tone: 'error', text: '批量复核失败：' + errorText(caught) });
          return null;
        } finally {
          setOp((prev) => Object.assign({}, prev, { resolving: false }));
        }
      }, [loadDetail, loadList, refreshCounts, notify]);

      /** 追问发送方式快捷开关：与设置页同一配置项，切换即持久化。 */
      const toggleSendMode = useCallback(async () => {
        const investigation = detailRef.current.investigation;
        const next = investigation && investigation.sendMode === 'confirm' ? 'auto' : 'confirm';
        try {
          await call('updateConfig', { values: { investFollowupSendMode: next } });
          await loadDetail(detailRef.current.id);
          notify({ tone: 'info', text: next === 'auto' ? '追问将自动发送（仅私聊）' : '追问改为需人工确认后发送' });
        } catch (caught) {
          notify({ tone: 'error', text: '切换失败：' + errorText(caught) });
        }
      }, [loadDetail, notify]);

      /** 重新展开被收起的草稿（结论/追问发送入口）。 */
      const reopenDraft = useCallback(async () => {
        const current = detailRef.current;
        if (!current.todo) return;
        setClosedDraft({ todoId: '', draftId: '' });
        await loadDetail(current.id);
      }, [loadDetail]);

      // 排查进行中（或等待回复）时轮询详情：续轮完成后面板自动出结论
      useEffect(() => {
        if (!active) return undefined;
        const investigation = detail.investigation;
        const status = investigation ? investigation.investStatus : '';
        if (!investigation || (status !== 'investigating' && status !== 'awaiting_reply')) return undefined;
        const timer = setInterval(() => { loadDetail(detail.id); }, 12000);
        return () => clearInterval(timer);
      }, [active, detail.id, detail.investigation ? detail.investigation.investStatus : '', loadDetail]);

      /** 列表快捷忽略：只关闭当前事项，不创建会话级抑制。 */
      const dismissItem = useCallback(async (todo) => {
        if (!todo || !todo.id) return false;
        setOp((prev) => Object.assign({}, prev, { busyId: todo.id }));
        try {
          await call('dismissTodo', {
            todoId: todo.id,
            scope: 'todo',
            days: 0,
            reason: '列表快捷忽略'
          });
          setDismissal({ todo: todo, undoing: false, error: '' });
          notify({ tone: 'success', text: '已忽略当前事项，可在队列上方撤销' });
          if (detailRef.current.id === todo.id) {
            setSelectedId('');
            setDetail({ id: '', todo: null, messages: [], events: [], draft: null, keyMessages: [], loading: false, error: '' });
          }
          await loadList(true);
          await refreshCounts();
          return true;
        } catch (caught) {
          notify({ tone: 'error', text: '忽略失败：' + errorText(caught) });
          return false;
        } finally {
          setOp((prev) => Object.assign({}, prev, { busyId: '' }));
        }
      }, [loadList, refreshCounts, notify]);

      /** 撤销快捷忽略：恢复事项并清理对应的单事项规则。 */
      const undoDismissal = useCallback(async () => {
        if (!dismissal || dismissal.undoing || !dismissal.todo) return;
        const todo = dismissal.todo;
        setDismissal((prev) => prev ? Object.assign({}, prev, { undoing: true, error: '' }) : prev);
        setOp((prev) => Object.assign({}, prev, { busyId: todo.id }));
        try {
          await call('restoreTodo', { todoId: todo.id });
          setDismissal(null);
          notify({ tone: 'success', text: '已撤销忽略，事项回到待处理' });
          await loadList(true);
          await refreshCounts();
        } catch (caught) {
          const message = errorText(caught);
          setDismissal((prev) => prev ? Object.assign({}, prev, { undoing: false, error: message }) : prev);
          notify({ tone: 'error', text: '撤销失败：' + message });
        } finally {
          setOp((prev) => Object.assign({}, prev, { busyId: '' }));
        }
      }, [dismissal, loadList, refreshCounts, notify]);

      /** 高级操作：仍按原确认弹窗忽略整个会话，不与单事项快捷忽略混用。 */
      const dismissConversation = useCallback(async (todo, params) => {
        if (!todo || !todo.id) return false;
        setOp((prev) => Object.assign({}, prev, { busyId: todo.id }));
        try {
          await call('dismissTodo', Object.assign({}, params || {}, { todoId: todo.id, scope: 'conversation' }));
          setDismissal(null);
          notify({ tone: 'success', text: '已忽略整个会话，可在「忽略规则」里恢复提醒' });
          await loadList(true);
          await refreshCounts();
          if (detailRef.current.id === todo.id) await loadDetail(todo.id);
          return true;
        } catch (caught) {
          notify({ tone: 'error', text: '忽略失败：' + errorText(caught) });
          return false;
        } finally {
          setOp((prev) => Object.assign({}, prev, { busyId: '' }));
        }
      }, [loadDetail, loadList, refreshCounts, notify]);

      const selected = useMemo(() => list.find((item) => item.id === selectedId) || null, [list, selectedId]);
      const replyLength = String(reply.text || '').trim().length;
      const limit = replyLimitOf(detail.draft ? detail.draft.mode : 'answer');

      return {
        tab: tab, setTab: setTab,
        keyword: keyword, setKeyword: setKeyword,
        sort: sort, setSort: setSort,
        sourceType: sourceType, setSourceType: setSourceType,
        tabs: WORK_TABS,
        list: list, loading: loading, error: error,
        counts: counts, attention: attention,
        selectedId: selectedId, selected: selected, select: select,
        detail: detail, reply: reply, setReplyText: setReplyText,
        replyLength: replyLength, limit: limit,
        op: op, receipt: receipt, sendIssue: sendIssue, setSendIssue: setSendIssue,
        dismissal: dismissal, dismissItem: dismissItem, undoDismissal: undoDismissal,
        clearDismissal: () => setDismissal(null),
        diagOpen: diagOpen, toggleDiag: () => setDiagOpen((value) => !value),
        timelineOpen: timelineOpen, toggleTimeline: () => setTimelineOpen((value) => !value),
        loadList: loadList, loadDetail: loadDetail, refreshCounts: refreshCounts,
        scan: scan, analyze: analyze, manual: manual, save: save, send: send, statusAction: statusAction,
        startInvestigate: startInvestigate, stopInvestigate: stopInvestigate,
        checkResolved: checkResolved, toggleSendMode: toggleSendMode, reopenDraft: reopenDraft,
        reviewAllResolutions: reviewAllResolutions, clearSuspected: clearSuspected,
        closeDraft: closeDraft,
        dismissTodo: dismissConversation
      };
    }
    // ======================================================================
    // 工作模块：待办队列与详情
    // ======================================================================
    function TodoQueue(props) {
      const app = props.app;
      const data = props.data;
      const filter = data.todoFilter;
      const setFilter = data.setTodoFilter;
      const bodyRef = useRef(null);
      useKeepScroll(bodyRef, props.visible !== false);
      const items = data.todos;
      const inactive = Boolean(data.todosLoading) && !items.length;
      const filtering = Boolean(filter.keyword.trim() || filter.status !== 'open' || filter.priority !== 'all' || filter.project !== 'all');

      return h('div', { className: 'epcp-pane epcp-queue' },
        h('div', { className: 'epcp-paneHead' },
          h('div', { className: 'epcp-paneTitle' }, '待办队列',
            h('span', { className: 'epcp-paneSub' }, String(items.length) + ' 项')
          ),
          h('div', { className: 'epcp-paneActions' },
            h(IconButton, { icon: 'filter', label: '忽略规则（恢复提醒）', onClick: () => app.openDialog({ type: 'suppressions' }) }),
            h(Button, {
              size: 'sm',
              icon: 'sync',
              loading: data.todoOp.scanning,
              busyText: '扫描中',
              onClick: data.scanTodos,
              title: '扫描最近 14 天的会话，生成需要处理的待办'
            }, '扫描')
          )
        ),
        h('div', { className: 'epcp-filters' },
          h('div', { className: 'epcp-row' },
            h('input', {
              className: 'epcp-input epcp-grow',
              type: 'search',
              placeholder: '搜索标题或会话',
              'aria-label': '搜索待办标题或会话',
              value: filter.keyword,
              onChange: (event) => setFilter(Object.assign({}, filter, { keyword: event.target.value }))
            })
          ),
          h('div', { className: 'epcp-row' },
            h('label', { className: 'epcp-srOnly', htmlFor: 'epcp-todo-status' }, '待办状态'),
            h('select', {
              id: 'epcp-todo-status',
              className: 'epcp-select',
              value: filter.status,
              onChange: (event) => setFilter(Object.assign({}, filter, { status: event.target.value }))
            }, TODO_STATUS_OPTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label))),
            h('label', { className: 'epcp-srOnly', htmlFor: 'epcp-todo-priority' }, '优先级'),
            h('select', {
              id: 'epcp-todo-priority',
              className: 'epcp-select',
              value: filter.priority,
              onChange: (event) => setFilter(Object.assign({}, filter, { priority: event.target.value }))
            }, PRIORITY_OPTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label))),
            (app.projects || []).length
              ? h('select', {
                className: 'epcp-select',
                'aria-label': '项目筛选',
                value: filter.project,
                onChange: (event) => setFilter(Object.assign({}, filter, { project: event.target.value }))
              },
                h('option', { value: 'all' }, '全部项目'),
                app.projects.map((project) => h('option', { key: project.id, value: project.id }, project.name))
              )
              : null
          )
        ),
        h('div', { className: 'epcp-paneBody', ref: bodyRef },
          data.todosError ? h(InlineAlert, {
            tone: 'error',
            title: '待办加载失败',
            actions: h(Button, { size: 'sm', icon: 'sync', onClick: () => data.loadTodos() }, '重试')
          }, data.todosError) : null,
          inactive ? h(Skeleton, { rows: 5, label: '正在读取本地待办…' }) : null,
          !inactive && !data.todosError && !items.length
            ? h(EmptyState, {
              icon: 'todo',
              title: filtering ? '没有符合当前筛选的结果' : '还没有待办',
              description: filtering
                ? '当前筛选条件下没有待办，可以清除筛选或切换状态。'
                : '扫描最近的消息后，需要你处理的内容会出现在这里。',
              action: filtering
                ? h(Button, {
                  size: 'sm',
                  onClick: () => setFilter({ status: 'open', priority: 'all', project: 'all', keyword: '' })
                }, '清除筛选')
                : h(Button, { size: 'sm', variant: 'primary', icon: 'sync', loading: data.todoOp.scanning, onClick: data.scanTodos }, '立即扫描')
            })
            : null,
          h('div', { className: 'epcp-list', role: 'list' },
            items.map((todo) => {
              const priority = priorityMeta(todo.priority);
              const status = todoStatusMeta(todo.status);
              const selected = data.selectedTodo && data.selectedTodo.id === todo.id;
              return h('div', { key: todo.id, role: 'listitem' },
                h('button', {
                  type: 'button',
                  className: 'epcp-item',
                  'aria-current': selected ? 'true' : undefined,
                  onClick: () => data.setSelectedTodoId(todo.id),
                  onDoubleClick: () => app.startCaseFromTodo(todo)
                },
                  h('div', { className: 'epcp-itemHead' },
                    priority.tone === 'danger' ? h(Badge, { tone: 'danger', icon: 'flag' }, priority.short) : null,
                    h('span', { className: 'epcp-itemTitle' }, todo.title || '（无标题）'),
                    h('span', { className: 'epcp-itemTime' }, relTime(todo.createdAt))
                  ),
                  todo.summary ? h('span', { className: 'epcp-itemPreview' }, todo.summary) : null,
                  h('span', { className: 'epcp-itemTags' },
                    todo.project ? h(Badge, { tone: 'brand' }, projectName(app.projects, todo.project)) : null,
                    h(Badge, null, CATEGORY_LABEL[todo.category] || '其他'),
                    h(Badge, { tone: status.tone }, status.label),
                    h('span', { className: 'epcp-meta' }, excerpt(todo.conversationTitle || '未知会话', 18))
                  )
                )
              );
            })
          )
        )
      );
    }

    function TodoDetail(props) {
      const app = props.app;
      const data = props.data;
      const todo = data.selectedTodo;
      const caseItem = props.caseItem;
      const bodyRef = useRef(null);
      useKeepScroll(bodyRef, props.visible !== false);

      if (!todo) {
        return h('div', { className: 'epcp-pane epcp-detail' },
          h(Placeholder, { icon: 'todo' }, '待办详情会显示在这里：选中左侧任意一条待办查看来源与建议动作。')
        );
      }
      const status = todoStatusMeta(todo.status);
      const cased = (app.cases || []).find((entry) => entry.todoId === todo.id) || caseItem || null;
      const busy = data.todoOp.dismissing === todo.id || data.todoOp.restoring === todo.id;
      const isDismissed = todo.status === 'dismissed';
      const isReplied = todo.status === 'replied';

      return h('div', { className: 'epcp-pane epcp-detail' },
        h('div', { className: 'epcp-detailHead' },
          h('div', { className: 'epcp-actions' },
            h(Badge, { tone: priorityMeta(todo.priority).tone === 'danger' ? 'danger' : 'neutral', icon: 'flag' }, priorityMeta(todo.priority).label),
            h(Badge, { tone: status.tone }, status.label),
            todo.project ? h(Badge, { tone: 'brand' }, projectName(app.projects, todo.project)) : null,
            h(Badge, null, CATEGORY_LABEL[todo.category] || '其他')
          ),
          h('h2', { className: 'epcp-detailTitle' }, todo.title || '（无标题）'),
          h('div', { className: 'epcp-detailMeta' },
            h('span', null, '来源会话：' + (todo.conversationTitle || todo.conversationId)),
            h('span', null, '生成于 ' + fmtTime(todo.createdAt)),
            h('span', null, '模型置信度 ' + Math.round(Number(todo.confidence || 0) * 100) + '%')
          )
        ),
        h('div', { className: 'epcp-detailBody', ref: bodyRef },
          h('section', { className: 'epcp-section' },
            h('h3', { className: 'epcp-sectionTitle' }, '事实摘要'),
            h('div', { className: 'epcp-quote' }, todo.summary || '（没有摘要）')
          ),
          todo.ask
            ? h('section', { className: 'epcp-section' },
              h('h3', { className: 'epcp-sectionTitle' }, '建议追问', h('span', { className: 'epcp-sectionSub' }, '信息不足时优先向对方确认')),
              h('div', { className: 'epcp-quote' }, todo.ask)
            )
            : null,
          isDismissed
            ? h(InlineAlert, {
              tone: 'info',
              title: '这条待办已被忽略',
              actions: h('div', { className: 'epcp-actions' },
                h(Button, {
                  size: 'sm',
                  icon: 'restore',
                  loading: data.todoOp.restoring === todo.id,
                  busyText: '恢复中',
                  onClick: () => data.restoreTodo(todo)
                }, '恢复提醒'),
                h(Button, { size: 'sm', variant: 'ghost', onClick: () => app.openDialog({ type: 'suppressions' }) }, '忽略规则')
              )
            }, '忽略期间该会话的新消息不会再生成待办；恢复后重新进入队列。')
            : null,
          cased
            ? h(InlineAlert, {
              tone: 'success',
              title: '已有办理记录',
              actions: h(Button, { size: 'sm', onClick: () => app.openCase(cased.id) }, '打开办理工作区')
            }, '最近一次分析：' + excerpt((cased.context && cased.context.lastMessage) || '（无摘要）', 90))
            : null,
          h('div', { className: 'epcp-actions' },
            h(Button, {
              icon: 'eye',
              onClick: () => app.showConversation(todo.conversationId)
            }, '查看来源消息'),
            isDismissed
              ? h(Button, {
                variant: 'primary',
                icon: 'restore',
                loading: busy,
                busyText: '恢复中',
                onClick: () => data.restoreTodo(todo)
              }, '恢复提醒')
              : h(Button, {
                variant: 'primary',
                icon: 'send',
                disabled: busy,
                onClick: () => app.startCaseFromTodo(todo)
              }, isReplied ? '继续办理' : '开始办理'),
            isDismissed
              ? null
              : h(Button, {
                variant: 'danger',
                icon: 'bell',
                disabled: busy,
                onClick: () => app.openDialog({ type: 'dismiss', todo: todo })
              }, '忽略…')
          ),
          isReplied
            ? h('p', { className: 'epcp-meta' }, '已回复的待办只在「全部」「已回复」筛选下显示；需要补充答复可直接再次办理。')
            : null
        )
      );
    }

    // ======================================================================
    // 工作模块：会话列表与时间线
    // ======================================================================
    function ConversationList(props) {
      const app = props.app;
      const data = props.data;
      const filter = data.msgFilter;
      const setFilter = data.setMsgFilter;
      const cards = data.cards;
      const inactive = Boolean(data.cardsLoading) && !cards.length;
      const bodyRef = useRef(null);
      useKeepScroll(bodyRef, props.visible !== false);

      return h('div', { className: 'epcp-pane epcp-queue' },
        h('div', { className: 'epcp-paneHead' },
          h('div', { className: 'epcp-paneTitle' }, '会话',
            h('span', { className: 'epcp-paneSub' }, cards.length ? '已加载 ' + cards.length + ' 个' : '')
          ),
          h('div', { className: 'epcp-paneActions' },
            h(IconButton, { icon: 'download', label: '导出当前筛选结果', onClick: () => app.openDialog({ type: 'export' }) }),
            h(IconButton, { icon: 'sparkles', label: '为前 20 个会话生成摘要', onClick: data.summarize, disabled: data.msgOp.summarizing }),
            h(Button, {
              size: 'sm',
              icon: 'sync',
              loading: data.msgOp.refreshing,
              busyText: '刷新中',
              onClick: () => data.loadCards()
            }, '刷新')
          )
        ),
        h('div', { className: 'epcp-filters' },
          h('div', { className: 'epcp-row' },
            RANGE_PRESETS.map((preset) => h(Button, {
              key: preset.key,
              size: 'sm',
              pressed: filter.preset === preset.key,
              onClick: () => data.applyPreset(preset.key)
            }, preset.label)),
            h('span', { className: 'epcp-meta' }, '或')
          ),
          h('div', { className: 'epcp-row' },
            h('label', { className: 'epcp-srOnly', htmlFor: 'epcp-msg-from' }, '起始日期'),
            h('input', {
              id: 'epcp-msg-from',
              className: 'epcp-input',
              type: 'date',
              style: { width: '128px' },
              value: filter.from,
              onChange: (event) => setFilter(Object.assign({}, filter, { preset: 'custom', from: event.target.value }))
            }),
            h('span', { className: 'epcp-meta' }, '至'),
            h('label', { className: 'epcp-srOnly', htmlFor: 'epcp-msg-to' }, '结束日期'),
            h('input', {
              id: 'epcp-msg-to',
              className: 'epcp-input',
              type: 'date',
              style: { width: '128px' },
              value: filter.to,
              onChange: (event) => setFilter(Object.assign({}, filter, { preset: 'custom', to: event.target.value }))
            })
          ),
          h('div', { className: 'epcp-row' },
            h('input', {
              className: 'epcp-input epcp-grow',
              type: 'search',
              placeholder: '搜索关键词',
              'aria-label': '搜索消息关键词',
              value: filter.keyword,
              onChange: (event) => setFilter(Object.assign({}, filter, { keyword: event.target.value }))
            })
          ),
          h('div', { className: 'epcp-row' },
            h('select', {
              className: 'epcp-select',
              'aria-label': '会话类型',
              value: filter.type,
              onChange: (event) => setFilter(Object.assign({}, filter, { type: event.target.value }))
            },
              h('option', { value: 'all' }, '全部会话'),
              h('option', { value: '1' }, '私聊'),
              h('option', { value: '3' }, '群聊')
            ),
            (app.projects || []).length
              ? h('select', {
                className: 'epcp-select',
                'aria-label': '项目筛选',
                value: filter.project,
                onChange: (event) => setFilter(Object.assign({}, filter, { project: event.target.value }))
              },
                h('option', { value: 'all' }, '全部项目'),
                app.projects.map((project) => h('option', { key: project.id, value: project.id }, project.name))
              )
              : null,
            h('label', { className: 'epcp-check' },
              h('input', {
                type: 'checkbox',
                checked: filter.onlyMine,
                onChange: (event) => setFilter(Object.assign({}, filter, { onlyMine: event.target.checked }))
              }),
              '仅我参与'
            ),
            h('label', { className: 'epcp-check' },
              h('input', {
                type: 'checkbox',
                checked: filter.unreadOnly,
                onChange: (event) => setFilter(Object.assign({}, filter, { unreadOnly: event.target.checked }))
              }),
              '仅未读'
            )
          )
        ),
        h('div', { className: 'epcp-paneBody', ref: bodyRef },
          data.cardsError ? h(InlineAlert, {
            tone: 'error',
            title: '会话加载失败',
            actions: h(Button, { size: 'sm', icon: 'sync', onClick: () => data.loadCards() }, '重试')
          }, data.cardsError) : null,
          inactive ? h(Skeleton, { rows: 5, label: '正在读取本地消息…' }) : null,
          !inactive && !data.cardsError && !cards.length
            ? h(EmptyState, {
              icon: 'chat',
              title: '该区间内没有消息',
              description: '换一个日期区间，或先在顶栏点「同步」从本机客户端拉取新消息。',
              action: h(Button, { size: 'sm', onClick: () => data.loadCards() }, '重新加载')
            })
            : null,
          h('div', { className: 'epcp-list', role: 'list' },
            cards.map((card) => {
              const selected = data.selectedConversation && data.selectedConversation.conversationId === card.conversationId;
              const summary = data.summaries[card.conversationId];
              return h('div', { key: card.conversationId, role: 'listitem' },
                h('button', {
                  type: 'button',
                  className: 'epcp-item',
                  'aria-current': selected ? 'true' : undefined,
                  onClick: () => data.setSelectedConversationId(card.conversationId),
                  onDoubleClick: () => app.startCaseFromConversation(card)
                },
                  h('div', { className: 'epcp-itemHead' },
                    h('span', { className: 'epcp-itemTitle' }, card.title || card.targetId),
                    card.unread ? h(Badge, { tone: 'danger' }, card.unread + '+') : null,
                    h('span', { className: 'epcp-itemTime' }, relTime(card.lastTime))
                  ),
                  summary
                    ? h('span', { className: 'epcp-itemPreview', style: { color: 'var(--epcp-brand)' } }, summary)
                    : h('span', { className: 'epcp-itemPreview' }, card.preview || '（没有消息预览）'),
                  h('span', { className: 'epcp-itemTags' },
                    h(Badge, null, Number(card.conversationType) === 3 ? '群聊' : '私聊'),
                    card.projectId ? h(Badge, { tone: 'brand' }, projectName(app.projects, card.projectId)) : null,
                    h('span', { className: 'epcp-meta' }, card.messageCount + ' 条')
                  )
                )
              );
            })
          ),
          cards.length
            ? h('p', { className: 'epcp-meta', style: { padding: '8px 4px' } }, '列表最多显示 300 个会话；摘要只处理前 20 个。')
            : null
        )
      );
    }

    function looksLikeStack(text) {
      const value = String(text || '');
      return /(Exception|Error:|Caused by:)|(^\s+at\s+[\w.$]+\()/m.test(value) || value.split('\n').length > 12;
    }

    function MessageItem(props) {
      const message = props.message;
      const mine = Number(message.direction) === 1;
      const [expanded, setExpanded] = useState(false);
      const code = looksLikeStack(message.text);
      const lines = String(message.text || '').split('\n');
      const long = lines.length > 12 || String(message.text || '').length > 600;
      return h('div', { className: 'epcp-msgRow' + (mine ? ' isMine' : '') },
        h('div', { className: 'epcp-msgAvatar', 'aria-hidden': 'true' }, (message.from || '?').slice(0, 1)),
        h('div', { className: 'epcp-msgMain' },
          h('div', { className: 'epcp-msgMeta' },
            h('span', { className: 'epcp-msgWho' }, message.from || (mine ? '我' : '对方')),
            mine ? h(Badge, { tone: 'brand' }, '我') : null,
            h('span', null, message.readable || fmtTime(message.sentTime))
          ),
          h('div', {
            className: 'epcp-msgText' + (code ? ' is-code' : ''),
            style: !expanded && long ? { maxHeight: '200px', overflow: 'hidden' } : undefined
          }, message.text || '（空消息）'),
          long
            ? h('button', {
              type: 'button',
              className: 'epcp-msgMore',
              'aria-expanded': expanded ? 'true' : 'false',
              onClick: () => setExpanded(!expanded)
            }, expanded ? '收起消息' : '展开完整消息（共 ' + lines.length + ' 行）')
            : null
        )
      );
    }

    function MessageTimeline(props) {
      const app = props.app;
      const data = props.data;
      const conversation = data.selectedConversation;
      const [state, setState] = useState({ conversationId: '', items: [], loading: false, error: '' });
      const guardRef = useRef(null);
      if (!guardRef.current) guardRef.current = createLatestGuard();
      const bodyRef = useRef(null);

      const conversationId = conversation ? conversation.conversationId : '';

      useEffect(() => {
        if (!conversationId) return undefined;
        const accept = guardRef.current();
        setState((prev) => (prev.conversationId === conversationId
          ? Object.assign({}, prev, { loading: true, error: '' })
          : { conversationId: conversationId, items: [], loading: true, error: '' }));
        const timer = setTimeout(async () => {
          try {
            const range = data.rangeMs();
            const list = await call('listMessages', {
              conversationId: conversationId,
              from: range.from,
              to: range.to,
              limit: 500
            });
            if (!accept()) return;
            setState({ conversationId: conversationId, items: Array.isArray(list) ? list : [], loading: false, error: '' });
          } catch (error) {
            if (!accept()) return;
            setState({ conversationId: conversationId, items: [], loading: false, error: errorText(error) });
          }
        }, 0);
        return () => {
          clearTimeout(timer);
        };
        // 只跟随「会话 + 日期区间」变化
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [conversationId, data.msgFilter.from, data.msgFilter.to]);

      useEffect(() => {
        const node = bodyRef.current;
        if (node && state.items.length) node.scrollTop = node.scrollHeight;
      }, [state.conversationId, state.items.length]);

      if (!conversation) {
        return h('div', { className: 'epcp-pane epcp-detail' },
          h(Placeholder, { icon: 'chat' }, '选中左侧会话查看时间线；也可以直接在列表里双击会话开始办理。')
        );
      }

      let lastDay = '';
      const rows = [];
      for (const message of state.items) {
        const day = fmtDay(message.sentTime);
        if (day !== lastDay) {
          lastDay = day;
          rows.push(h('div', { key: 'day-' + day, className: 'epcp-dayDivider' }, dayText(day)));
        }
        rows.push(h(MessageItem, { key: message.uid || message.messageId || String(rows.length), message: message }));
      }

      return h('div', { className: 'epcp-pane epcp-detail' },
        h('div', { className: 'epcp-paneHead' },
          h('div', { className: 'epcp-paneTitle' },
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, conversation.title || conversation.targetId),
            h(Badge, null, Number(conversation.conversationType) === 3 ? '群聊' : '私聊'),
            conversation.projectId ? h(Badge, { tone: 'brand' }, projectName(app.projects, conversation.projectId)) : null
          ),
          h('div', { className: 'epcp-paneActions' },
            h('span', { className: 'epcp-paneSub' }, state.items.length ? '已加载 ' + state.items.length + ' 条（上限 500）' : '')
          )
        ),
        h('div', { className: 'epcp-paneBody is-flush', ref: bodyRef },
          state.loading ? h('div', { style: { padding: '16px' } }, h(Skeleton, { rows: 4, label: '正在读取消息…' })) : null,
          state.error ? h('div', { style: { padding: '16px' } }, h(InlineAlert, { tone: 'error', title: '消息加载失败' }, state.error)) : null,
          !state.loading && !state.error && !state.items.length
            ? h(EmptyState, {
              icon: 'chat',
              title: '这个会话在当前区间内没有消息',
              description: '调整日期区间后再看，或直接在下方开始办理。'
            })
            : null,
          state.items.length ? h('div', { className: 'epcp-timeline' }, rows) : null
        ),
        h('div', { className: 'epcp-paneFoot' },
          h('div', { className: 'epcp-actions' },
            h(Button, {
              variant: 'primary',
              icon: 'send',
              onClick: () => app.startCaseFromConversation(conversation)
            }, '开始办理'),
            h(Button, { icon: 'sparkles', loading: data.msgOp.summarizing, busyText: '生成中', onClick: data.summarize }, '摘要（前 20）'),
            h(Button, { icon: 'download', onClick: () => app.openDialog({ type: 'export' }) }, '导出…')
          )
        )
      );
    }

    // ======================================================================
    // 事项工作台：队列与右侧原位办理
    // ======================================================================
    function ItemQueue(props) {
      const app = props.app;
      const wb = props.wb;
      const bodyRef = useRef(null);
      useKeepScroll(bodyRef, props.visible !== false);
      const items = wb.list;
      const inactive = Boolean(wb.loading) && !items.length;
      const filtering = Boolean(wb.keyword.trim() || wb.sourceType !== 'all');

      const onKeyDown = (event) => {
        if (!items.length) return;
        const index = Math.max(0, items.findIndex((item) => item.id === wb.selectedId));
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const next = event.key === 'ArrowDown'
            ? Math.min(items.length - 1, index + 1)
            : Math.max(0, index - 1);
          if (items[next]) {
            wb.select(items[next].id);
            const node = bodyRef.current && bodyRef.current.querySelector('[data-item-id="' + items[next].id + '"]');
            if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
          }
          return;
        }
        if (event.key === 'Enter' && items[index]) {
          event.preventDefault();
          wb.select(items[index].id);
        }
      };

      return h('div', { className: 'epcp-pane epcp-queue' },
        h('div', { className: 'epcp-paneHead' },
          h('div', { className: 'epcp-paneTitle' }, '事项队列',
            h('span', { className: 'epcp-paneSub' }, String(items.length) + ' 项')
          ),
          h('div', { className: 'epcp-paneActions' },
            h(IconButton, { icon: 'filter', label: '忽略规则（恢复提醒）', onClick: () => app.openDialog({ type: 'suppressions' }) }),
            h(Button, {
              size: 'sm',
              icon: 'check',
              loading: wb.op.resolving,
              busyText: '复核中',
              onClick: wb.reviewAllResolutions,
              title: '批量复核：根据聊天记录判断活跃事项是否已被对方确认解决，达标自动完成并移出队列'
            }, '检查已解决'),
            h(Button, {
              size: 'sm',
              icon: 'sync',
              loading: wb.op.scanning,
              busyText: '分析中',
              onClick: wb.scan,
              title: '手动分析尚未处理的新消息：立即分析，不再等私聊静默期'
            }, '分析新消息')
          )
        ),
        h('div', { className: 'epcp-filters' },
          h('div', { className: 'epcp-sourceFilter' },
            h(Segmented, {
              label: '按会话类型筛选事项',
              value: wb.sourceType,
              options: SOURCE_TYPE_OPTIONS,
              onChange: wb.setSourceType
            })
          ),
          h('div', { className: 'epcp-row' },
            h('input', {
              className: 'epcp-input epcp-grow',
              type: 'search',
              placeholder: '搜索事项标题或项目',
              'aria-label': '搜索事项',
              value: wb.keyword,
              onChange: (event) => wb.setKeyword(event.target.value)
            }),
            h('select', {
              className: 'epcp-select',
              'aria-label': '排序方式',
              value: wb.sort,
              onChange: (event) => wb.setSort(event.target.value)
            },
              h('option', { value: 'queue' }, '等最久的优先'),
              h('option', { value: 'recent' }, '最近更新')
            )
          )
        ),
        h('div', { className: 'epcp-paneBody', ref: bodyRef, onKeyDown: onKeyDown },
          wb.error ? h(InlineAlert, {
            tone: 'error',
            title: '事项加载失败',
            actions: h(Button, { size: 'sm', icon: 'sync', onClick: () => wb.loadList() }, '重试')
          }, wb.error) : null,
          inactive ? h(Skeleton, { rows: 5, label: '正在读取事项队列…' }) : null,
          !inactive && !wb.error && !items.length
            ? h(EmptyState, {
              icon: 'todo',
              title: filtering ? '没有符合条件的事项' : '没有需要处理的事项',
              description: filtering
                ? '换个关键词或分类，或切到「等待 / 稍后 / 关注」看看。'
                : '新消息会先做增量分析；需要我推进的才会出现在这里，其余留在关注摘要。',
              action: filtering
                ? h(Button, { size: 'sm', onClick: () => { wb.setKeyword(''); wb.setSourceType('all'); } }, '清空筛选')
                : h(Button, { size: 'sm', variant: 'primary', icon: 'sync', loading: wb.op.scanning, onClick: wb.scan }, '分析新消息')
            })
            : null,
          wb.dismissal ? h('div', { className: 'epcp-undoBar', role: 'status', 'aria-live': 'polite' },
            h('div', { className: 'epcp-undoText' },
              h('div', { className: 'epcp-undoTitle' }, '已忽略当前事项'),
              h('div', null, excerpt(wb.dismissal.todo && wb.dismissal.todo.title, 46) || '（无标题）', ' · 不影响该会话后续新事项'),
              wb.dismissal.error ? h('div', { className: 'epcp-undoError' }, '撤销失败：' + wb.dismissal.error) : null
            ),
            h(Button, {
              size: 'sm',
              icon: 'restore',
              loading: wb.dismissal.undoing,
              busyText: '撤销中',
              onClick: wb.undoDismissal
            }, '撤销'),
            h(IconButton, { icon: 'close', label: '关闭忽略提示', onClick: wb.clearDismissal })
          ) : null,
          h('div', { className: 'epcp-list', role: 'list' },
            items.map((item) => {
              const status = itemStatusMeta(item.status);
              const selected = wb.selectedId === item.id;
              const itemBusy = wb.op.busyId === item.id;
              return h('div', { key: item.id, role: 'listitem', className: 'epcp-itemCard' + (selected ? ' is-selected' : '') },
                h('button', {
                  type: 'button',
                  className: 'epcp-item',
                  'data-item-id': item.id,
                  'aria-current': selected ? 'true' : undefined,
                  onClick: () => wb.select(item.id),
                  title: item.title
                },
                  h('div', { className: 'epcp-itemHead' },
                    h('span', { className: 'epcp-itemTitle' }, item.title || '（无标题）'),
                    h('span', { className: 'epcp-itemTime' }, relTime(item.lastActivityAt))
                  ),
                  item.summary ? h('span', { className: 'epcp-itemPreview' }, item.summary) : null,
                  h('span', { className: 'epcp-itemTags' },
                    h(Badge, { icon: Number(item.conversationType) === 3 ? 'chat' : 'user' }, conversationKindLabel(item)),
                    item.project ? h(Badge, { tone: 'brand' }, projectName(app.projects, item.project)) : null,
                    h(Badge, { tone: status.tone }, status.label),
                    item.investStatus && item.investStatus !== 'idle'
                      ? h(Badge, { tone: item.investStatus === 'concluded' ? 'success' : item.investStatus === 'awaiting_reply' ? 'brand' : 'warning' },
                          item.investStatus === 'investigating' ? '排查中'
                          : item.investStatus === 'awaiting_reply' ? '等待回复'
                          : item.investStatus === 'pending_send' ? '待发追问'
                          : item.investStatus === 'concluded' ? '已有结论'
                          : '排查停止')
                      : null,
                    item.suspectedResolvedAt ? h(Badge, { tone: 'warning' }, '疑似已解决') : null,
                    item.quiet ? h(Badge, { tone: 'warning' }, '免打扰') : null,
                    h('span', { className: 'epcp-meta' }, waitText(item)),
                    item.hasUpdate ? h(Badge, { tone: 'warning' }, '有更新') : null
                  )
                ),
                h('div', { className: 'epcp-itemQuick' },
                  h(Button, {
                    size: 'sm',
                    variant: 'ghost',
                    icon: 'trash',
                    loading: itemBusy,
                    busyText: '处理中',
                    disabled: Boolean(wb.op.busyId) && !itemBusy,
                    title: '只忽略当前事项，不屏蔽该会话',
                    'aria-label': '忽略事项：' + (item.title || '无标题'),
                    onClick: () => wb.dismissItem(item)
                  }, '忽略')
                )
              );
            })
          )
        )
      );
    }

    function AttentionPane(props) {
      const wb = props.wb;
      const groups = wb.attention;
      return h('div', { className: 'epcp-pane epcp-detail' },
        h('div', { className: 'epcp-detailHead' },
          h('h2', { className: 'epcp-detailTitle' }, '关注摘要'),
          h('div', { className: 'epcp-detailMeta' },
            h('span', null, '免打扰群与普通群里的弱信号，不进主队列，也不弹提醒。'),
            h('span', null, '共 ' + groups.length + ' 个会话')
          )
        ),
        h('div', { className: 'epcp-detailBody' },
          !groups.length ? h(Placeholder, { icon: 'bell' }, '暂时没有需要关注的弱信号。') : null,
          groups.map((group) => h('section', { key: group.conversationId, className: 'epcp-section' },
            h('div', { className: 'epcp-sectionTitle' },
              (group.conversationType === 1 ? '私聊 · ' : '群聊 · ') + (group.conversationTitle || '未知会话'),
              h('span', { className: 'epcp-sectionSub' }, group.count + ' 条 · ' + relTime(group.lastAt))
            ),
            h('div', { className: 'epcp-msgRows' },
              (group.items || []).map((item) => h('div', { key: item.uid, className: 'epcp-msgRow' },
                h('div', { className: 'epcp-msgRowHead' },
                  h('span', { className: 'epcp-msgRowFrom' }, item.senderName || '对方'),
                  h('span', { className: 'epcp-meta' }, fmtTime(item.sentTime)),
                  item.reason ? h('span', { className: 'epcp-meta' }, '· ' + item.reason) : null
                ),
                h('div', { className: 'epcp-msgText' }, item.text)
              ))
            )
          ))
        )
      );
    }

    /** 排查面板：状态条 + 轮次时间线 + 结论卡。结论只显示在这里，发送由人工决定。 */
    function InvestigationPanel(props) {
      const app = props.app;
      const wb = props.wb;
      const investigation = wb.detail.investigation;
      if (!investigation || investigation.investStatus === 'idle') return null;
      const status = investigation.investStatus;
      const conclusion = investigation.conclusion;
      const turns = investigation.turns || [];
      const busy = wb.op.investigating || wb.op.sending;
      const hasDraft = Boolean(wb.detail.draft);

      const meta = {
        investigating: { tone: 'info', label: '排查中', text: '正在检索项目代码并分析聊天记录，完成后自动更新。' },
        pending_send: { tone: 'warning', label: '需要再次发送信息', text: '排查发现信息不足，追问已生成' + (hasDraft ? '：请在下方确认后发送。' : '：点「重新排查」或「人工起草」展开追问。') },
        awaiting_reply: { tone: 'info', label: '等待对方回复', text: '追问已发出，对方回复后会自动继续排查，无需人工操作。' },
        concluded: { tone: 'success', label: '已有结论', text: '排查完成，结论如下；发送与否由你决定。' },
        stopped: { tone: 'warning', label: '排查已停止', text: '' }
      }[status] || { tone: 'info', label: status, text: '' };
      const lastStop = turns.filter((turn) => turn.verdict === 'stopped' || turn.verdict === 'error').slice(-1)[0];

      return h('section', { className: 'epcp-section' },
        h('div', { className: 'epcp-sectionTitle' },
          '排查进度',
          h('span', { className: 'epcp-sectionSub' }, '第 ' + (investigation.round || 0) + ' 轮'),
          h(Badge, { tone: status === 'concluded' ? 'success' : status === 'stopped' || status === 'pending_send' ? 'warning' : 'brand' }, meta.label),
          status === 'investigating' || status === 'awaiting_reply'
            ? h(Button, { size: 'sm', icon: 'close', disabled: busy, onClick: wb.stopInvestigate, title: '人工中止，保留轮次记录' }, '停止排查')
            : null
        ),
        h(InlineAlert, { tone: meta.tone, title: meta.label },
          status === 'stopped'
            ? (lastStop ? (lastStop.error || '已停止') + '；可重新排查或人工处理。' : '排查已停止；可重新排查或人工处理。')
            : meta.text),
        conclusion && status === 'concluded'
          ? h('div', { className: 'epcp-investConclusion' },
              h('div', null,
                h('div', { className: 'epcp-conclusionLabel' }, '问题定位'),
                h('div', { className: 'epcp-conclusionValue' }, conclusion.problem || '（未定位）')),
              conclusion.cause
                ? h('div', null,
                    h('div', { className: 'epcp-conclusionLabel' }, '原因'),
                    h('div', { className: 'epcp-conclusionValue' }, conclusion.cause))
                : null,
              h('div', null,
                h('div', { className: 'epcp-conclusionLabel' }, '解决方案'),
                h('div', { className: 'epcp-conclusionValue' }, conclusion.solution || '（未给出）')),
              Array.isArray(conclusion.evidence) && conclusion.evidence.length
                ? h('div', null,
                    h('div', { className: 'epcp-conclusionLabel' }, '证据'),
                    conclusion.evidence.slice(0, 8).map((item, index) =>
                      h('div', { key: index, className: 'epcp-meta' }, item)))
                : null,
              conclusion.confidence !== undefined && conclusion.confidence !== null
                ? h('div', { className: 'epcp-meta' }, '置信度 ' + Math.round(Number(conclusion.confidence) * 100) + '%')
                : null,
              h('div', { className: 'epcp-row' },
                h(Button, {
                  size: 'sm',
                  variant: 'primary',
                  icon: 'send',
                  disabled: busy,
                  onClick: async () => {
                    if (!hasDraft) await wb.reopenDraft();
                    app.notify({ tone: 'info', text: '结论回复已展开在下方，编辑后点「发送」' });
                  },
                  title: '把结论回复展开到下方编辑区，编辑后人工发送'
                }, '编辑并发送结论'),
                h(Button, { size: 'sm', icon: 'check', disabled: busy, onClick: () => wb.statusAction('complete') }, '完成事项'),
                h(Button, { size: 'sm', icon: 'restore', disabled: busy, onClick: () => wb.startInvestigate(true) }, '重新排查')
              )
            )
          : null,
        turns.length
          ? h('div', { className: 'epcp-row', style: { flexDirection: 'column', alignItems: 'stretch', gap: '8px' } },
              turns.map((turn, index) => {
                const tone = turn.verdict === 'concluded' ? 'is-concluded'
                  : turn.verdict === 'need_info' ? 'is-need'
                  : 'is-stop';
                const live = status === 'investigating' && index === turns.length - 1;
                return h('div', {
                  key: turn.round + '-' + turn.createdAt,
                  className: 'epcp-investTurn ' + tone + (live ? ' is-live' : '')
                },
                  h('div', { className: 'epcp-msgRowHead' },
                    h('span', { className: 'epcp-meta' },
                      '第 ' + turn.round + ' 轮 · ' + fmtTime(turn.createdAt)
                      + (turn.evidenceCount ? ' · 证据 ' + turn.evidenceCount + ' 处' : '')
                      + (turn.missing && turn.missing.length ? ' · 缺 ' + turn.missing.length + ' 项' : ''))
                  ),
                  h('div', { className: 'epcp-msgText' },
                    turn.verdict === 'concluded' ? '✅ 得出结论'
                    : turn.verdict === 'need_info' ? '追问：' + (turn.followupText || '（未生成追问）')
                    : turn.verdict === 'stopped' ? '已停止：' + (turn.error || '达到轮次上限或人工中止')
                    : turn.verdict === 'error' ? '失败：' + (turn.error || '')
                    : turn.verdict),
                  turn.missing && turn.missing.length
                    ? h('div', { className: 'epcp-meta' }, '仍缺：' + turn.missing.join('、'))
                    : null
                );
              })
            )
          : null
      );
    }

    /** 回复区：默认就是最终 IM 正文，内部诊断不进入这里。 */
    function ReplyPanel(props) {
      const app = props.app;
      const wb = props.wb;
      const todo = wb.detail.todo;
      const draft = wb.detail.draft;
      const textRef = useRef(null);
      const length = wb.replyLength;
      const over = length > wb.limit;
      const busy = wb.op.analyzing || wb.op.sending || wb.op.investigating || wb.op.resolving;
      const target = todo ? todo.conversationTitle || '该会话' : '';
      const issue = wb.sendIssue;

      const onKeyDown = (event) => {
        if ((event.ctrlKey || event.metaKey) && (event.key === 's' || event.key === 'S')) {
          event.preventDefault();
          wb.save();
          return;
        }
        if (event.key === 'Escape') {
          if (wb.diagOpen) {
            event.preventDefault();
            wb.toggleDiag();
            return;
          }
          if (draft && wb.closeDraft) {
            event.preventDefault();
            wb.closeDraft();
          }
        }
      };

      if (!draft) {
        const investigation = wb.detail.investigation;
        const investStatus = investigation ? investigation.investStatus : 'idle';
        const sendMode = investigation ? investigation.sendMode : 'auto';
        const running = investStatus === 'investigating' || investStatus === 'awaiting_reply';
        const restartable = investStatus === 'stopped' || investStatus === 'concluded';
        return h('div', { className: 'epcp-reply' },
          h('div', { className: 'epcp-sectionTitle' }, '排查', h('span', { className: 'epcp-sectionSub' }, '多轮排查直到出结论，不跳页')),
          h('div', { className: 'epcp-row' },
            h(Button, {
              variant: 'primary',
              icon: 'sparkles',
              loading: wb.op.investigating,
              busyText: '正在排查…',
              disabled: running,
              onClick: () => wb.startInvestigate(restartable),
              title: running
                ? '排查进行中，可在上方停止'
                : restartable
                  ? '从头开始一轮新的排查'
                  : '开始多轮排查：信息不足自动追问，出结论后显示在面板'
            }, running ? '排查中（第 ' + ((investigation && investigation.round) || 0) + ' 轮）…' : restartable ? '重新排查' : '开始排查'),
            h(Button, {
              size: 'md',
              icon: sendMode === 'auto' ? 'bolt' : 'eye',
              disabled: wb.op.investigating,
              onClick: wb.toggleSendMode,
              title: '切换追问发送方式（与设置页同一配置项）：重要问题可切为人工审核'
            }, sendMode === 'auto' ? '追问自动发' : '追问需确认'),
            h(Button, { size: 'md', icon: 'edit', disabled: busy, onClick: wb.manual }, '人工起草'),
            h(Button, {
              size: 'md',
              icon: 'check',
              loading: wb.op.resolving,
              busyText: '复核中…',
              disabled: busy,
              onClick: wb.checkResolved,
              title: '根据会话记录判断该事项是否已被对方确认解决；达标自动完成'
            }, '检查是否已解决')
          ),
          h('p', { className: 'epcp-meta' }, '排查会自动检索项目代码并分析聊天记录；信息不足时按上方开关自动追问或等人工确认，结论只显示在面板，发送始终由你决定。')
        );
      }

      return h('div', { className: 'epcp-reply' },
        h('div', { className: 'epcp-sectionTitle' },
          '建议回复',
          h('span', { className: 'epcp-sectionSub' }, '可直接编辑，默认就是最终 IM 正文'),
          draft.mode === 'legacy' ? h(Badge, { tone: 'warning' }, '旧版长草稿') : null
        ),
        wb.reply.stale
          ? h(InlineAlert, { tone: 'warning', title: '事项有新消息' }, '草稿基于较早的上下文，发送前请重新核对内容。')
          : null,
        h('textarea', {
          ref: textRef,
          className: 'epcp-textarea epcp-replyInput',
          value: wb.reply.text,
          rows: 6,
          placeholder: '写一句能直接发出去的话，通常 80–160 字就够了',
          'aria-label': '回复正文',
          disabled: busy,
          onChange: (event) => wb.setReplyText(event.target.value),
          onKeyDown: onKeyDown
        }),
        h('div', { className: 'epcp-replyFoot' },
          h('span', { className: 'epcp-meta' }, '发送到：' + (target || '未确定会话')),
          h('span', { className: 'epcp-meta ' + (over ? 'is-warn' : '') }, length + ' / ' + wb.limit + ' 字'),
          h('span', { className: 'epcp-meta' },
            wb.op.saving ? '保存中…' : wb.reply.dirty ? '未保存' : (wb.reply.savedAt ? '已保存 ' + fmtClock(wb.reply.savedAt) : '未修改')
          )
        ),
        h('div', { className: 'epcp-row' },
          h(Button, {
            variant: 'primary',
            icon: 'send',
            loading: wb.op.sending,
            busyText: '正在发送…',
            disabled: busy || !String(wb.reply.text || '').trim(),
            onClick: () => app.openSendPreview(),
            title: '发送前会展示最终全文与目标会话'
          }, '发送到「' + (target || '会话') + '」'),
          h(Button, { size: 'md', icon: 'save', loading: wb.op.saving, disabled: busy || !wb.reply.dirty, onClick: wb.save }, '保存'),
          h(Button, { size: 'md', icon: 'chat', disabled: busy, onClick: () => wb.analyze('followup') }, '改为追问'),
          h(Button, { size: 'md', icon: 'restore', disabled: busy, onClick: () => wb.analyze('answer') }, '重新生成'),
          h(Button, { size: 'md', variant: 'ghost', disabled: busy, onClick: wb.closeDraft, title: '收起草稿，回到办理入口；草稿保留在服务器，不会丢失' }, '取消')
        ),
        issue
          ? h(InlineAlert, {
            tone: issue.code === 'UNKNOWN' ? 'error' : 'warning',
            title: issue.code === 'UNKNOWN' ? '发送结果未知' : '发送前需要确认',
            actions: issue.code === 'TOO_LONG'
              ? h(Button, { size: 'sm', variant: 'danger', onClick: () => wb.send({ forceLong: true }) }, '仍然发送')
              : (issue.code === 'STALE_TODO' || issue.code === 'STALE_DRAFT')
                ? h(Button, { size: 'sm', variant: 'danger', onClick: () => wb.send({ acceptStale: true }) }, '我已核对，仍然发送')
                : null
          }, issue.code === 'UNKNOWN'
            ? issue.message + ' 请先在客户端核对是否已发出、查审计记录，不要直接重试。正文已保留在输入框。'
            : issue.message)
          : null,
        wb.receipt
          ? h('div', { className: 'epcp-receipt' },
            h(Icon, { name: 'check', size: 14 }),
            h('span', null, '已发送到「' + (wb.receipt.title || target) + '」 · ' + fmtClock(wb.receipt.at)),
            wb.receipt.messageUId ? h('span', { className: 'epcp-meta' }, '消息号 ' + wb.receipt.messageUId.slice(0, 12)) : null,
            wb.receipt.duplicate ? h(Badge, null, '内容重复，已按幂等处理') : null
          )
          : null
      );
    }

    /** 内部诊断：默认折叠，代码依据不外发。项目代码排查不依赖草稿，随时可展开。 */
    function DiagnosisPanel(props) {
      const wb = props.wb;
      const todo = wb.detail.todo;
      const draft = wb.detail.draft;
      const summary = (draft && draft.internalSummary) || [];
      const missing = (draft && draft.missing) || [];
      const evidence = (draft && draft.evidence) || [];
      const searchSeq = useRef(0);
      const [pattern, setPattern] = useState('');
      const [search, setSearch] = useState(null);
      const [searching, setSearching] = useState(false);
      const todoId = todo ? todo.id : '';
      // 切换事项时清掉上一个项目的检索结果，避免命中顶着新项目名显示
      useEffect(() => {
        searchSeq.current += 1;
        setSearch(null);
        setSearching(false);
      }, [todoId]);
      if (!draft && !todo) return null;

      const CODE_SEARCH_LIMIT = 20;
      const CODE_LAYER_LABEL = { project: '项目层', province: '省版层', product: '产品层' };

      /** 在归属项目的三层代码里直接检索；没有草稿也能查。 */
      const runCodeSearch = async () => {
        const keyword = String(pattern || '').trim();
        if (!keyword) {
          props.app.notify({ tone: 'warning', text: '先输入要检索的关键字：报错信息、类名、表名或页面名' });
          return;
        }
        if (searching) return;
        searchSeq.current += 1;
        const mine = searchSeq.current;
        setSearching(true);
        try {
          const result = await call('codeSearch', {
            projectId: (todo && todo.project) || '',
            pattern: keyword,
            limit: CODE_SEARCH_LIMIT
          });
          if (searchSeq.current !== mine) return;
          setSearch({ keyword: keyword, result: result || null });
        } catch (error) {
          if (searchSeq.current === mine) props.app.notify({ tone: 'error', text: '项目代码排查失败：' + errorText(error) });
        } finally {
          if (searchSeq.current === mine) setSearching(false);
        }
      };

      let searchView = null;
      if (search) {
        const result = search.result || {};
        const hits = Array.isArray(result.hits) ? result.hits : [];
        searchView = hits.length
          ? h('div', { className: 'epcp-section' },
            h('p', { className: 'epcp-meta' },
              '「' + search.keyword + '」命中 ' + hits.length + ' 条'
                + (result.scanned ? ' · 扫描 ' + result.scanned + ' 个文件' : '')
                + (result.truncated ? ' · 命中过多已截断，把关键字写具体些' : '')
            ),
            h('div', { className: 'epcp-evidence' },
              hits.slice(0, CODE_SEARCH_LIMIT).map((hit, index) => {
                const location = (hit.relative || hit.file || '未知文件') + ':' + (hit.line || 0);
                return h('button', {
                  key: 'cs-' + index,
                  type: 'button',
                  className: 'epcp-evidenceItem',
                  title: '点击复制 文件:行号',
                  onClick: () => copyText(location).then((ok) => props.app.notify({
                    tone: ok ? 'success' : 'warning',
                    text: ok ? '已复制 ' + location : '复制失败，请手动记录 ' + location
                  }))
                },
                  h('span', { className: 'epcp-evidenceLoc' }, location),
                  h('span', { className: 'epcp-meta' }, (CODE_LAYER_LABEL[hit.layer] || hit.layer || '代码层') + (hit.writable ? ' · 可写' : '')),
                  h('span', { className: 'epcp-evidenceText' }, String(hit.text || '').slice(0, 160))
                );
              })
            )
          )
          : h('div', { className: 'epcp-section' },
            h('p', { className: 'epcp-meta' }, '未在项目中找到匹配内容'),
            h('p', { className: 'epcp-meta' }, '换个更短的关键字再试：错误码、类名、表名、页面名或菜单名。')
          );
      }

      return h('div', { className: 'epcp-diag' },
        h('button', {
          type: 'button',
          className: 'epcp-diagToggle',
          'aria-expanded': wb.diagOpen ? 'true' : 'false',
          onClick: wb.toggleDiag
        },
          h(Icon, { name: wb.diagOpen ? 'down' : 'right', size: 14 }),
          '内部诊断与代码证据',
          draft ? h('span', { className: 'epcp-meta' }, summary.length + ' 条结论 · ' + evidence.length + ' 处依据') : null,
          h('span', { className: 'epcp-meta' }, '（默认不进入发送正文）')
        ),
        wb.diagOpen
          ? h('div', { className: 'epcp-diagBody' },
            draft
              ? (summary.length
                ? h('ul', { className: 'epcp-diagList' }, summary.slice(0, 3).map((line, index) => h('li', { key: 'sum-' + index }, line)))
                : h('p', { className: 'epcp-meta' }, '这次没有可用的内部结论。'))
              : null,
            draft && missing.length
              ? h('div', { className: 'epcp-section' },
                h('div', { className: 'epcp-sectionTitle' }, '待确认'),
                h('ul', { className: 'epcp-diagList' }, missing.slice(0, 2).map((line, index) => h('li', { key: 'miss-' + index }, line)))
              )
              : null,
            draft && evidence.length
              ? h('div', { className: 'epcp-section' },
                h('div', { className: 'epcp-sectionTitle' }, '代码依据', h('span', { className: 'epcp-sectionSub' }, '文件:行号，可点击复制')),
                h('div', { className: 'epcp-evidence' },
                  evidence.slice(0, 8).map((hit, index) => h('button', {
                    key: 'ev-' + index,
                    type: 'button',
                    className: 'epcp-evidenceItem',
                    title: '点击复制 文件:行号',
                    onClick: () => {
                      const text = (hit.relative || hit.file || '') + ':' + (hit.line || '');
                      copyText(text).then((ok) => props.app.notify({
                        tone: ok ? 'success' : 'warning',
                        text: ok ? '已复制 ' + text : '复制失败，请手动记录 ' + text
                      }));
                    }
                  },
                    h('span', { className: 'epcp-evidenceLoc' }, (hit.relative || hit.file || '') + ':' + (hit.line || '')),
                    h('span', { className: 'epcp-evidenceText' }, String(hit.text || '').slice(0, 120))
                  ))
                )
              )
              : null,
            h('div', { className: 'epcp-section' },
              h('div', { className: 'epcp-sectionTitle' }, '项目代码排查',
                h('span', { className: 'epcp-sectionSub' }, '在对应项目的项目层/省版层/产品层里直接检索')),
              todo && todo.project
                ? h('div', { className: 'epcp-row' },
                  h(Badge, { tone: 'brand' }, projectName(props.app.projects, todo.project)),
                  todo.projectSource === 'member' && todo.projectMember
                    ? h('span', { className: 'epcp-meta', title: '该会话里出现的人员已配置到该项目，事项默认归属该项目' }, '按人员 · ' + todo.projectMember)
                    : null
                )
                : h('p', { className: 'epcp-meta is-warn' }, '未识别项目：检索会用第一个项目；到设置里给项目配置 members（人员），或在项目映射里补充关键词'),
              h('div', { className: 'epcp-row' },
                h('input', {
                  className: 'epcp-input epcp-grow',
                  type: 'text',
                  placeholder: '输入报错关键字、类名、表名或页面名',
                  value: pattern,
                  'aria-label': '项目代码排查关键字',
                  onChange: (event) => setPattern(event.target.value),
                  onKeyDown: (event) => {
                    // 中文输入法用回车选词时不要触发检索
                    if (event.key !== 'Enter' || (event.nativeEvent && event.nativeEvent.isComposing)) return;
                    event.preventDefault();
                    runCodeSearch();
                  }
                }),
                h(Button, { icon: 'search', loading: searching, busyText: '检索中', onClick: runCodeSearch }, '检索')
              ),
              searchView
            ),
            draft && draft.aiMeta && draft.aiMeta.degraded
              ? h('p', { className: 'epcp-meta is-warn' }, '这条草稿是规则兜底生成（模型不可用），发送前请逐条核对。')
              : null
          )
          : null
      );
    }

    function ItemDetail(props) {
      const app = props.app;
      const wb = props.wb;
      const todo = wb.detail.todo;
      const bodyRef = useRef(null);
      useKeepScroll(bodyRef, props.visible !== false);

      if (wb.detail.error) {
        return h('div', { className: 'epcp-pane epcp-detail' },
          h(InlineAlert, {
            tone: 'error',
            title: '事项详情加载失败',
            actions: h(Button, { size: 'sm', icon: 'sync', onClick: () => wb.loadDetail(wb.selectedId) }, '重试')
          }, wb.detail.error)
        );
      }
      if (!todo) {
        return h('div', { className: 'epcp-pane epcp-detail' },
          wb.detail.loading
            ? h('div', { className: 'epcp-detailBody' }, h(Skeleton, { rows: 6, label: '正在读取事项…' }))
            : h(Placeholder, { icon: 'todo' }, '选中左侧任意事项：右侧会立即显示需要我做什么、最近关键消息和可发送的回复。')
        );
      }
      const status = itemStatusMeta(todo.status);
      const messages = wb.detail.messages || [];
      const keyMessages = (wb.detail.keyMessages && wb.detail.keyMessages.length ? wb.detail.keyMessages : messages.slice(-3));
      const busy = wb.op.busyId === todo.id || wb.op.analyzing || wb.op.sending;

      return h('div', { className: 'epcp-pane epcp-detail' },
        h('div', { className: 'epcp-detailHead' },
          h('h2', { className: 'epcp-detailTitle' }, todo.title || '（无标题）'),
          h('div', { className: 'epcp-detailMeta' },
            h('span', null, conversationKindLabel(todo) + ' · ' + (todo.conversationTitle || '未知会话')),
            h(Badge, { tone: status.tone }, status.label),
            todo.quiet ? h(Badge, { tone: 'warning' }, '免打扰') : null,
            todo.project ? h(Badge, { tone: 'brand' }, projectName(app.projects, todo.project)) : null,
            todo.project && todo.projectSource === 'member' && todo.projectMember
              ? h('span', { className: 'epcp-meta', title: '该会话里出现的人员已配置到该项目，事项默认归属该项目' }, '按人员 · ' + todo.projectMember)
              : null,
            h('span', null, waitText(todo)),
            h('span', null, '版本 ' + todo.version)
          )
        ),
        h('div', { className: 'epcp-detailBody', ref: bodyRef },
          h('section', { className: 'epcp-section' },
            h('div', { className: 'epcp-sectionTitle' }, '需要我做什么'),
            h('div', { className: 'epcp-quote' }, todo.ask || todo.summary || '（没有可用摘要）')
          ),
          todo.suspectedResolvedAt
            ? h(InlineAlert, {
              tone: 'warning',
              title: '疑似已解决',
              actions: h('div', { className: 'epcp-row' },
                h(Button, {
                  size: 'sm',
                  variant: 'primary',
                  icon: 'check',
                  disabled: busy,
                  onClick: () => wb.statusAction('complete')
                }, '确认完成'),
                h(Button, {
                  size: 'sm',
                  icon: 'close',
                  disabled: busy,
                  onClick: wb.clearSuspected
                }, '还没解决')
              )
            }, '聊天记录里出现解决确认，但置信度未达自动完成门槛，请确认是否已处理完。')
            : null,
          h('section', { className: 'epcp-section' },
            h('div', { className: 'epcp-sectionTitle' },
              '最近关键消息',
              h('span', { className: 'epcp-sectionSub' }, '按时间顺序'),
              h(Button, {
                size: 'sm',
                icon: wb.timelineOpen ? 'down' : 'right',
                onClick: wb.toggleTimeline
              }, wb.timelineOpen ? '收起时间线' : '完整时间线（' + messages.length + '）')
            ),
            (wb.timelineOpen ? messages : keyMessages).slice(-12).map((message, index) => h('div', {
              key: (message.uid || 'm') + '-' + index,
              className: 'epcp-msgRow' + (message.relation === 'reply' ? ' is-mine' : '')
            },
              h('div', { className: 'epcp-msgRowHead' },
                h('span', { className: 'epcp-msgRowFrom' }, message.senderName || (message.direction === 1 ? '我' : '对方')),
                h('span', { className: 'epcp-meta' }, fmtTime(message.sentTime)),
                message.relation && message.relation !== 'source'
                  ? h('span', { className: 'epcp-meta' }, '· ' + (RELATION_LABEL[message.relation] || '关联'))
                  : null
              ),
              h('div', { className: 'epcp-msgText' }, message.text || '（空消息）')
            )),
            !messages.length ? h('p', { className: 'epcp-meta' }, '这条事项还没有关联到具体消息。') : null
          ),
          h(InvestigationPanel, { app: app, wb: wb }),
          h(ReplyPanel, { app: app, wb: wb }),
          h(DiagnosisPanel, { app: app, wb: wb }),
          h('section', { className: 'epcp-section' },
            h('div', { className: 'epcp-sectionTitle' }, '更多操作'),
            h('div', { className: 'epcp-row' },
              h(Button, { size: 'sm', icon: 'clock', disabled: busy, onClick: () => wb.statusAction('snooze', 60) }, '稍后 1 小时'),
              h(Button, { size: 'sm', icon: 'flag', disabled: busy, onClick: () => wb.statusAction('snooze', 60 * 24) }, '明天再看'),
              h(Button, { size: 'sm', icon: 'check', disabled: busy, onClick: () => wb.statusAction('complete') }, '完成'),
              todo.status === 'expired' || todo.status === 'done' || todo.status === 'dismissed'
                ? h(Button, { size: 'sm', icon: 'restore', disabled: busy, onClick: () => wb.statusAction('restore') }, '恢复')
                : null,
              h(Button, { size: 'sm', icon: 'trash', disabled: busy, onClick: () => wb.dismissItem(todo) }, '忽略当前事项'),
              h(Button, { size: 'sm', icon: 'bell', disabled: busy, onClick: () => app.openDialog({ type: 'dismiss', todo: todo }) }, '忽略整个会话…'),
              h(Button, { size: 'sm', icon: 'external', onClick: () => app.showConversation(todo.conversationId) }, '查看完整会话')
            )
          )
        )
      );
    }

    function WorkItemBench(props) {
      if (props.wb.tab === 'attention') {
        return h('div', { className: 'epcp-split' }, h(AttentionPane, { wb: props.wb }));
      }
      return h('div', { className: 'epcp-split' },
        h(ItemQueue, { app: props.app, wb: props.wb, visible: props.visible }),
        h(ItemDetail, { app: props.app, wb: props.wb, visible: props.visible })
      );
    }

    function WorkTodos(props) {
      return h('div', { className: 'epcp-split' },
        h(TodoQueue, { app: props.app, data: props.data, visible: props.visible }),
        h(TodoDetail, { app: props.app, data: props.data, caseItem: props.caseItem, visible: props.visible })
      );
    }

    function WorkMessages(props) {
      return h('div', { className: 'epcp-split' },
        h(ConversationList, { app: props.app, data: props.data, visible: props.visible }),
        h(MessageTimeline, { app: props.app, data: props.data })
      );
    }

    // ======================================================================
    // 办理工作区：数据与操作
    // ======================================================================
    function useCaseData(options) {
      const app = options.app;
      const caseId = options.caseId;
      const [load, setLoad] = useState({ id: '', item: null, loading: false, error: '' });
      const [draftStates, setDraftStates] = useState({});
      const [activeDraftId, setActiveDraftId] = useState('');
      const [sendResults, setSendResults] = useState({});
      const [op, setOp] = useState({ analyzing: false, saving: false, sending: false, followingUp: false });
      const guardRef = useRef(null);
      if (!guardRef.current) guardRef.current = createLatestGuard();
      const loadRef = useRef(load);
      loadRef.current = load;
      const draftsRef = useRef(draftStates);
      draftsRef.current = draftStates;

      useEffect(() => {
        if (!caseId) {
          setLoad({ id: '', item: null, loading: false, error: '' });
          return undefined;
        }
        const accept = guardRef.current();
        setLoad((prev) => (prev.id === caseId
          ? Object.assign({}, prev, { loading: true, error: '' })
          : { id: caseId, item: null, loading: true, error: '' }));
        call('getCase', { caseId })
          .then((item) => {
            if (!accept()) return;
            setLoad({ id: caseId, item: item || null, loading: false, error: item ? '' : 'Case 不存在或已被删除' });
          })
          .catch((error) => {
            if (accept()) setLoad((prev) => Object.assign({}, prev, { loading: false, error: errorText(error) }));
          });
        return undefined;
      }, [caseId, app.dataRefreshKey]);

      // 新草稿进入本地编辑态；已有未保存修改不被服务器文本覆盖
      useEffect(() => {
        const item = load.item;
        if (!item || !Array.isArray(item.drafts)) return;
        setDraftStates((prev) => {
          let changed = false;
          const next = Object.assign({}, prev);
          for (const draft of item.drafts) {
            const current = next[draft.id];
            const serverText = draft.content || '';
            if (!current) {
              changed = true;
              next[draft.id] = {
                text: serverText,
                base: serverText,
                dirty: false,
                saving: false,
                savedAt: Number(draft.createdAt) || 0,
                error: '',
                stale: false
              };
            } else if (!current.dirty && current.base !== serverText) {
              changed = true;
              next[draft.id] = Object.assign({}, current, { text: serverText, base: serverText, stale: false });
            } else if (current.dirty && current.base !== serverText) {
              changed = true;
              next[draft.id] = Object.assign({}, current, { stale: true });
            }
          }
          return changed ? next : prev;
        });
      }, [load.item]);

      useEffect(() => {
        const drafts = (load.item && load.item.drafts) || [];
        if (!drafts.length) {
          if (activeDraftId) setActiveDraftId('');
          return;
        }
        if (!drafts.some((draft) => draft.id === activeDraftId)) setActiveDraftId(drafts[0].id);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [load.item]);

      const currentDrafts = (load.item && load.item.drafts) || [];
      const activeDraft = currentDrafts.find((draft) => draft.id === activeDraftId) || currentDrafts[0] || null;
      const activeState = activeDraft ? draftsRef.current[activeDraft.id] || null : null;
      const receipt = activeDraft ? sendResults[activeDraft.id] || null : null;
      const sentByStatus = Boolean(activeDraft && activeDraft.status === 'sent' && !receipt);

      const setDraftText = useCallback((draftId, text) => {
        setDraftStates((prev) => {
          const current = prev[draftId];
          if (!current) return prev;
          return Object.assign({}, prev, {
            [draftId]: Object.assign({}, current, { text: text, dirty: text !== current.base, error: '' })
          });
        });
      }, []);

      const patchDraft = useCallback((draftId, patch) => {
        setDraftStates((prev) => {
          const current = prev[draftId];
          if (!current) return prev;
          return Object.assign({}, prev, { [draftId]: Object.assign({}, current, patch) });
        });
      }, []);

      const saveDraft = useCallback(async (draftId) => {
        const state = draftsRef.current[draftId];
        if (!state) return false;
        if (!state.dirty) return true;
        patchDraft(draftId, { saving: true, error: '' });
        setOp((prev) => Object.assign({}, prev, { saving: true }));
        try {
          const updated = await call('updateDraft', { draftId: draftId, content: state.text });
          const content = updated && typeof updated.content === 'string' ? updated.content : state.text;
          patchDraft(draftId, { text: content, base: content, dirty: false, saving: false, savedAt: Date.now(), error: '', stale: false });
          app.notify({ tone: 'success', text: '草稿已保存 · ' + fmtClock(Date.now()) });
          return true;
        } catch (error) {
          patchDraft(draftId, { saving: false, error: errorText(error) });
          app.notify({ tone: 'error', text: '草稿保存失败，修改仍保留在当前页面' });
          return false;
        } finally {
          setOp((prev) => Object.assign({}, prev, { saving: false }));
        }
      }, [app, patchDraft]);

      const analyze = useCallback(async () => {
        if (!caseId) return null;
        setOp((prev) => Object.assign({}, prev, { analyzing: true }));
        try {
          const result = await call('analyzeCase', { caseId: caseId });
          const item = (result && result.case) || null;
          if (item) setLoad({ id: caseId, item: item, loading: false, error: '' });
          const draft = result && result.draft;
          if (draft && draft.id) setActiveDraftId(draft.id);
          if (draft && draft.aiMeta && draft.aiMeta.degraded) {
            app.notify({ tone: 'warning', text: '模型生成失败，已用规则兜底生成草稿，请核对依据' });
          } else {
            app.notify({ tone: 'success', text: '分析完成：命中 ' + ((item && item.context && item.context.evidence) || []).length + ' 处代码证据' });
          }
          app.refreshCases();
          return item;
        } catch (error) {
          setLoad((prev) => Object.assign({}, prev, { error: errorText(error) }));
          app.notify({ tone: 'error', text: '分析失败：' + errorText(error) });
          return null;
        } finally {
          setOp((prev) => Object.assign({}, prev, { analyzing: false }));
        }
      }, [caseId, app]);

      const reload = useCallback(async () => {
        if (!caseId) return null;
        try {
          const item = await call('getCase', { caseId: caseId });
          setLoad({ id: caseId, item: item || null, loading: false, error: item ? '' : 'Case 不存在或已被删除' });
          return item;
        } catch (error) {
          setLoad((prev) => Object.assign({}, prev, { error: errorText(error) }));
          return null;
        }
      }, [caseId]);

      /** 发送预览所需的数据快照：正文、目标、降级标记。 */
      const prepareSend = useCallback(() => {
        const item = loadRef.current.item;
        if (!item) return null;
        const draft = (item.drafts || []).find((entry) => entry.id === activeDraftId) || (item.drafts || [])[0];
        if (!draft) return null;
        if (draft.status === 'sent' || sendResults[draft.id]) return null;
        const state = draftsRef.current[draft.id] || null;
        return {
          caseId: item.id,
          draftId: draft.id,
          text: state ? state.text : draft.content || '',
          dirty: Boolean(state && state.dirty),
          conversationTitle: (item.context && item.context.conversationTitle) || '未知会话',
          conversationId: (item.context && item.context.conversationId) || '',
          source: (item.context && item.context.source) || '',
          degraded: Boolean(draft.aiMeta && draft.aiMeta.degraded)
        };
      }, [activeDraftId, sendResults]);

      /** 真实发送：先保存同一正文，再等 Host 返回；成功后写本地回执，刷新失败也不覆盖。 */
      const send = useCallback(async (draftId, text) => {
        setOp((prev) => Object.assign({}, prev, { sending: true }));
        try {
          await call('updateDraft', { draftId: draftId, content: text });
          patchDraft(draftId, { base: text, dirty: false, savedAt: Date.now(), error: '' });
          const result = await call('sendDraft', { draftId: draftId, confirm: true });
          if (result && result.ok) {
            const nextReceipt = {
              draftId: draftId,
              messageUId: result.messageUId || '',
              messageId: result.messageId || 0,
              sentTime: result.sentTime || Date.now(),
              duplicate: Boolean(result.duplicate)
            };
            setSendResults((prev) => Object.assign({}, prev, { [draftId]: nextReceipt }));
            app.notify({
              tone: 'success',
              text: '已发送' + (result.messageUId ? ' · ' + result.messageUId : '') + ' · ' + fmtTime(nextReceipt.sentTime) + (result.duplicate ? '（与近期内容重复，未重复投递）' : '')
            });
            try {
              const fresh = await call('getCase', { caseId: caseId });
              if (fresh) setLoad({ id: caseId, item: fresh, loading: false, error: '' });
            } catch {
              /* 刷新失败不影响已成功的发送回执 */
            }
            app.refreshCases();
            return { ok: true, receipt: nextReceipt };
          }
          const message = (result && (result.message || result.code)) || '发送失败';
          app.notify({ tone: 'error', text: '发送失败：' + message });
          return { ok: false, error: message };
        } catch (error) {
          app.notify({ tone: 'error', text: '发送结果未知：' + errorText(error) + '。请先在客户端确认是否已发出，再决定是否重试。' });
          return { ok: false, error: errorText(error), unknown: true };
        } finally {
          setOp((prev) => Object.assign({}, prev, { sending: false }));
        }
      }, [app, caseId, patchDraft]);

      const prepareFollowup = useCallback(() => {
        const item = loadRef.current.item;
        if (!item) return null;
        const templates = (app.config && app.config.templates) || [];
        if (!templates.length) {
          app.notify({ tone: 'warning', text: '没有可用的固定追问模板，请先在设置里确认配置' });
          return null;
        }
        const context = item.context || {};
        const question = [item.title, context.lastMessage].filter(Boolean).join(' ');
        return {
          caseId: item.id,
          conversationId: context.conversationId || '',
          conversationTitle: context.conversationTitle || '未知会话',
          question: question,
          templates: templates
        };
      }, [app]);

      const followup = useCallback(async (params) => {
        setOp((prev) => Object.assign({}, prev, { followingUp: true }));
        try {
          const result = await call('autoFollowup', {
            conversationId: params.conversationId,
            question: params.question,
            templateId: params.templateId
          });
          return result || { ok: false, skipped: true, reasons: ['没有返回结果'] };
        } catch (error) {
          return { ok: false, skipped: true, reasons: [errorText(error)] };
        } finally {
          setOp((prev) => Object.assign({}, prev, { followingUp: false }));
        }
      }, []);

      return {
        load: load, item: load.item, caseId: caseId,
        drafts: currentDrafts, activeDraft: activeDraft, activeDraftId: activeDraftId, setActiveDraftId: setActiveDraftId,
        draftStates: draftStates, activeState: activeState,
        setDraftText: setDraftText, saveDraft: saveDraft, analyze: analyze, reload: reload,
        prepareSend: prepareSend, send: send,
        prepareFollowup: prepareFollowup, followup: followup,
        receipt: receipt, sentByStatus: sentByStatus, sendResults: sendResults,
        op: op
      };
    }

    // ======================================================================
    // 办理工作区：界面
    // ======================================================================
    function CaseQueue(props) {
      const app = props.app;
      const cases = app.cases || [];
      return h('div', { className: 'epcp-pane epcp-queueCase' },
        h('div', { className: 'epcp-paneHead' },
          h('div', { className: 'epcp-paneTitle' }, '办理队列', h('span', { className: 'epcp-paneSub' }, cases.length + ' 个')),
          h('div', { className: 'epcp-paneActions' },
            h(IconButton, { icon: 'sync', label: '刷新办理队列', onClick: app.refreshCases })
          )
        ),
        h('div', { className: 'epcp-paneBody' },
          cases.length
            ? h('div', { className: 'epcp-list', role: 'list' },
              cases.map((item) => h('div', { key: item.id, role: 'listitem' },
                h('button', {
                  type: 'button',
                  className: 'epcp-item',
                  'aria-current': item.id === app.caseId ? 'true' : undefined,
                  onClick: () => app.openCase(item.id)
                },
                  h('div', { className: 'epcp-itemHead' },
                    h('span', { className: 'epcp-itemTitle' }, item.title || '（无标题）'),
                    h('span', { className: 'epcp-itemTime' }, relTime(item.createdAt))
                  ),
                  h('span', { className: 'epcp-itemTags' },
                    item.projectId ? h(Badge, { tone: 'brand' }, projectName(app.projects, item.projectId)) : h(Badge, null, '未识别项目'),
                    h(Badge, { tone: item.status === 'replied' ? 'success' : 'neutral' }, item.status === 'replied' ? '已回复' : item.status === 'analyzed' ? '已分析' : '待处理'),
                    h('span', { className: 'epcp-meta' }, excerpt((item.context && item.context.conversationTitle) || '', 14))
                  )
                )
              ))
            )
            : h(EmptyState, {
              icon: 'todo',
              title: '还没有办理记录',
              description: '在待办或消息里点「开始办理」，这里会保留每次办理的上下文和草稿。'
            })
        )
      );
    }

    function SourcePane(props) {
      const item = props.item;
      const context = (item && item.context) || {};
      const messages = Array.isArray(context.messages) ? context.messages : [];
      return h('div', { className: 'epcp-caseCol is-source' },
        h('div', { className: 'epcp-caseColHead' },
          h('div', { className: 'epcp-caseColTitle' }, h(Icon, { name: 'chat', size: 14 }), '① 原消息'),
          h('div', { className: 'epcp-caseColSub' }, messages.length ? messages.length + ' 条（只读）' : '只读')
        ),
        h('div', { className: 'epcp-caseBody' },
          messages.length
            ? h('div', null, messages.map((message, index) => h('div', {
              key: message.uid || String(index),
              className: 'epcp-msgRow' + (message.from === '我' ? ' isMine' : ''),
              style: { gridTemplateColumns: '1fr' }
            },
              h('div', { className: 'epcp-msgMain' },
                h('div', { className: 'epcp-msgMeta' },
                  h('span', { className: 'epcp-msgWho' }, message.from || '对方'),
                  h('span', null, message.sentTime ? fmtTime(message.sentTime) : '')
                ),
                h('div', { className: 'epcp-msgText' }, message.text || '（空消息）')
              )
            )))
            : h(EmptyState, {
              icon: 'chat',
              title: '没有可用的原消息',
              description: '这条 Case 是从其他入口创建的；可以回到消息列表查看完整上下文。'
            })
        )
      );
    }

    function EvidenceItem(props) {
      const hit = props.hit;
      const [open, setOpen] = useState(false);
      const location = (hit.relative || hit.file || '未知文件') + ':' + (hit.line || 0);
      return h('div', { className: 'epcp-evidenceItem' },
        h('button', {
          type: 'button',
          className: 'epcp-evidenceLoc',
          style: { background: 'transparent', border: 0, padding: 0, textAlign: 'left' },
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen(!open),
          title: location
        }, location),
        h('div', { className: 'epcp-evidenceText' + (open ? ' is-open' : '') }, hit.text || '（无命中片段）')
      );
    }

    function EvidencePane(props) {
      const app = props.app;
      const item = props.item;
      const context = (item && item.context) || {};
      const evidence = Array.isArray(context.evidence) ? context.evidence : [];
      const missing = Array.isArray(context.missing) ? context.missing : [];
      const facts = context.facts || {};
      const draft = props.activeDraft;
      const meta = (draft && draft.aiMeta) || {};
      const metaMissing = Array.isArray(meta.missing) ? meta.missing : [];
      const degraded = Boolean(meta.degraded);

      const factItems = [];
      if (facts.env) factItems.push(h(Badge, { key: 'env', tone: 'warning' }, facts.env));
      (facts.projectCodes || []).slice(0, 3).forEach((code) => factItems.push(h(Badge, { key: 'code-' + code }, code)));
      (facts.classes || []).slice(0, 4).forEach((name) => factItems.push(h(Badge, { key: 'cls-' + name }, name)));
      (facts.errors || []).slice(0, 3).forEach((name) => factItems.push(h(Badge, { key: 'err-' + name, tone: 'danger' }, excerpt(name, 30))));
      (facts.menus || []).slice(0, 3).forEach((name) => factItems.push(h(Badge, { key: 'menu-' + name }, name)));
      (facts.tableNames || []).slice(0, 3).forEach((name) => factItems.push(h(Badge, { key: 'tbl-' + name }, name)));

      const allMissing = missing.length ? missing : metaMissing;

      return h('div', { className: 'epcp-caseCol is-evidence' },
        h('div', { className: 'epcp-caseColHead' },
          h('div', { className: 'epcp-caseColTitle' }, h(Icon, { name: 'code', size: 14 }), '② 分析与证据'),
          h('div', { className: 'epcp-caseColSub' }, evidence.length ? '命中 ' + evidence.length + ' 处' : '未命中')
        ),
        h('div', { className: 'epcp-caseBody' },
          h('div', { style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '10px' } },
            factItems.length
              ? h('div', { className: 'epcp-section' },
                h('h3', { className: 'epcp-sectionTitle' }, '抽取到的事实'),
                h('div', { className: 'epcp-actions' }, factItems)
              )
              : null,
            allMissing.length
              ? h(InlineAlert, {
                tone: 'warning',
                title: '信息不足，send 前建议先追问',
                actions: h(Button, { size: 'sm', onClick: () => app.openFollowup(props.caseId) }, '用固定模板追问…')
              }, h('ul', { style: { margin: 0, paddingLeft: '18px' } },
                allMissing.map((entry, index) => h('li', { key: index }, entry))
              ))
              : null,
            degraded
              ? h(InlineAlert, {
                tone: 'warning',
                title: '当前草稿是规则兜底生成',
                actions: h(Button, {
                  size: 'sm',
                  icon: 'sync',
                  loading: props.op && props.op.analyzing,
                  onClick: props.onAnalyze
                }, '重试生成')
              }, '模型生成失败：' + (meta.error || '未返回错误详情') + '。请核对证据后再使用。')
              : null,
            !evidence.length
              ? h(EmptyState, {
                icon: 'code',
                title: '未在项目中找到直接依据',
                description: '可以补充页面地址、报错原文或项目编号后重新生成；也可以切到省版/产品层再检索。'
              })
              : h('div', { className: 'epcp-section' },
                h('h3', { className: 'epcp-sectionTitle' }, '代码命中', h('span', { className: 'epcp-sectionSub' }, '文件与行号来自本地检索结果')),
                h('div', { className: 'epcp-evidence' },
                  evidence.map((hit, index) => h(EvidenceItem, { key: (hit.relative || '') + ':' + hit.line + ':' + index, hit: hit }))
                )
              )
          )
        )
      );
    }

    function DraftPane(props) {
      const app = props.app;
      const data = props.data;
      const item = data.item;
      const draft = data.activeDraft;
      const state = data.activeState;
      const receipt = data.receipt;
      const sent = Boolean(receipt) || data.sentByStatus;
      const meta = (draft && draft.aiMeta) || {};
      const text = state ? state.text : '';
      const dirty = Boolean(state && state.dirty);
      const stale = Boolean(state && state.stale);
      const saving = Boolean(state && state.saving);
      const saveError = state && state.error ? state.error : '';

      useEffect(() => {
        app.setDirty('case-draft', dirty && !sent);
        return () => app.setDirty('case-draft', false);
      }, [dirty, sent, app]);

      if (!draft) {
        return h('div', { className: 'epcp-caseCol is-draft' },
          h('div', { className: 'epcp-caseColHead' },
            h('div', { className: 'epcp-caseColTitle' }, h(Icon, { name: 'send', size: 14 }), '③ 草稿与发送')
          ),
          h('div', { className: 'epcp-caseBody' },
            h(EmptyState, {
              icon: 'sparkles',
              title: '还没有草稿',
              description: '点「生成草稿」让助手检索代码并起草答复；也可以人工撰写。',
              action: h(Button, {
                variant: 'primary',
                icon: 'sparkles',
                loading: data.op.analyzing,
                busyText: '正在分析…',
                onClick: data.analyze
              }, '生成草稿')
            })
          )
        );
      }

      const statusLine = !draft
        ? null
        : sent
          ? h('span', { className: 'epcp-draftStatus is-saved' }, h(Icon, { name: 'check', size: 14 }), '已发送，本条草稿不可再次发送')
          : saving
            ? h('span', { className: 'epcp-draftStatus' }, h(Spinner, { size: 12, label: '正在保存' }), '正在保存草稿…')
            : saveError
              ? h('span', { className: 'epcp-draftStatus is-error' }, h(Icon, { name: 'error', size: 14 }), '保存失败：' + saveError)
              : dirty
                ? h('span', { className: 'epcp-draftStatus is-dirty' }, h(Icon, { name: 'info', size: 14 }), '未保存更改 · Ctrl/Cmd+S 保存')
                : h('span', { className: 'epcp-draftStatus is-saved' }, h(Icon, { name: 'check', size: 14 }), '已保存 · ' + fmtClock(state ? state.savedAt : draft.createdAt));

      return h('div', { className: 'epcp-caseCol is-draft' },
        h('div', { className: 'epcp-caseColHead' },
          h('div', { className: 'epcp-caseColTitle' }, h(Icon, { name: 'send', size: 14 }), '③ 草稿与发送'),
          h('div', { className: 'epcp-caseColSub' },
            h('select', {
              className: 'epcp-select',
              style: { height: '26px', fontSize: '12px' },
              'aria-label': '选择草稿版本',
              value: draft.id,
              onChange: (event) => data.setActiveDraftId(event.target.value)
            },
              data.drafts.map((entry, index) => h('option', { key: entry.id, value: entry.id },
                '草稿 v' + (data.drafts.length - index) + ' · ' + fmtTime(entry.createdAt)
              ))
            )
          )
        ),
        h('div', { className: 'epcp-draftBar' },
          h(Badge, { tone: sent ? 'success' : meta.degraded ? 'warning' : 'brand' },
            sent ? '已发送' : meta.degraded ? '规则兜底' : dirty ? '人工已修改' : 'AI 生成'),
          statusLine,
          stale ? h(Badge, { tone: 'warning' }, '来源已更新，发送前请重新核对') : null
        ),
        h('div', { className: 'epcp-editor' },
          h('label', { className: 'epcp-srOnly', htmlFor: 'epcp-draft-text' }, '草稿正文'),
          h('textarea', {
            id: 'epcp-draft-text',
            className: 'epcp-textarea is-mono',
            value: text,
            readOnly: sent,
            disabled: sent,
            placeholder: '在这里撰写答复，或点「重新生成」让助手起草',
            onChange: (event) => data.setDraftText(draft.id, event.target.value),
            onKeyDown: (event) => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                data.saveDraft(draft.id);
              }
            }
          }),
          receipt
            ? h('div', { className: 'epcp-receipt' },
              '已发送 · UID ' + (receipt.messageUId || '（客户端未回传）') +
              ' · ' + fmtTime(receipt.sentTime) +
              (receipt.duplicate ? ' · 内容与近期重复，未重复投递' : '') +
              ' · 可在「审计」查看记录'
            )
            : data.sentByStatus
              ? h('div', { className: 'epcp-receipt' }, '这条草稿此前已发送（UID ' + (draft.sentUid || '未知') + '）。如需补发请点「重新生成」得到新草稿。')
              : null
        ),
        h('div', { className: 'epcp-send' },
          h('div', { className: 'epcp-sendTarget' },
            h('span', { className: 'epcp-sendTargetLabel' }, '发送至：'),
            h('span', { className: 'epcp-strong' }, (item.context && item.context.conversationTitle) || '未知会话'),
            h('span', { className: 'epcp-meta' }, 'EpointMsg / 本机客户端'),
            dirty ? h(Badge, { tone: 'warning' }, '有未保存修改，发送前会自动保存') : null
          ),
          h('div', { className: 'epcp-actions' },
            h(Button, {
              icon: 'save',
              loading: saving,
              busyText: '保存中',
              disabled: sent || !dirty,
              onClick: () => data.saveDraft(draft.id)
            }, '保存草稿'),
            h(Button, {
              icon: 'sparkles',
              loading: data.op.analyzing,
              busyText: '正在分析…',
              disabled: sent,
              onClick: data.analyze,
              title: '重新检索代码并生成一份新草稿（会新增草稿版本）'
            }, '重新生成'),
            h(Button, {
              icon: 'bell',
              disabled: sent,
              onClick: () => app.openFollowup(item.id)
            }, '固定模板追问…'),
            h('span', { className: 'epcp-grow', style: { flex: 1 } }),
            h(Button, {
              variant: 'primary',
              icon: 'eye',
              disabled: sent || !String(text).trim(),
              onClick: () => app.openSendPreview(item.id),
              title: '打开发送前检查：展示最终全文与目标会话'
            }, '预览并发送')
          )
        )
      );
    }

    function CaseWorkspace(props) {
      const app = props.app;
      const data = props.data;
      const item = data.item;
      const [tab, setTab] = useState('draft');

      const tabs = [
        { value: 'source', label: '原消息' },
        { value: 'evidence', label: '证据' },
        { value: 'draft', label: '草稿' }
      ];

      const narrow = app.widthClass === 'epcp-w-md' || app.widthClass === 'epcp-w-sm';

      if (data.load.loading && !item) {
        return h('div', { className: 'epcp-pane epcp-detail' },
          h('div', { style: { padding: '20px' } }, h(Skeleton, { rows: 6, label: '正在打开办理记录…' }))
        );
      }
      if (data.load.error && !item) {
        return h('div', { className: 'epcp-pane epcp-detail' },
          h('div', { style: { padding: '20px' } },
            h(InlineAlert, {
              tone: 'error',
              title: '办理记录加载失败',
              actions: h(Button, { size: 'sm', icon: 'sync', onClick: data.reload }, '重试')
            }, data.load.error)
          )
        );
      }
      if (!item) {
        return h('div', { className: 'epcp-pane epcp-detail' },
          h(Placeholder, { icon: 'todo' }, '从左侧办理队列选择一个 Case，或在待办/消息里开始办理。')
        );
      }

      const context = item.context || {};
      return h('div', { className: 'epcp-pane epcp-detail' },
        h('div', { className: 'epcp-paneHead' },
          h('div', { className: 'epcp-paneTitle' },
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || '（无标题）'),
            item.projectId ? h(Badge, { tone: 'brand' }, projectName(app.projects, item.projectId)) : h(Badge, { tone: 'warning' }, '未识别项目'),
            h(Badge, null, context.conversationTitle || '未知会话')
          ),
          h('div', { className: 'epcp-paneActions' },
            h(Button, {
              size: 'sm',
              icon: 'sparkles',
              loading: data.op.analyzing,
              busyText: '分析中',
              onClick: data.analyze
            }, '重新分析')
          )
        ),
        narrow
          ? h('div', { className: 'epcp-filters' },
            h(Segmented, { label: '办理视图', value: tab, options: tabs, onChange: setTab })
          )
          : null,
        narrow
          ? h('div', { className: 'epcp-caseCols' },
            tab === 'source' ? h(SourcePane, { item: item }) : null,
            tab === 'evidence' ? h(EvidencePane, { item: item, app: app, caseId: item.id, activeDraft: data.activeDraft, op: data.op, onAnalyze: data.analyze }) : null,
            tab === 'draft' ? h(DraftPane, { item: item, app: app, data: data }) : null
          )
          : h('div', { className: 'epcp-caseCols' },
            h(SourcePane, { item: item }),
            h(EvidencePane, { item: item, app: app, caseId: item.id, activeDraft: data.activeDraft, op: data.op, onAnalyze: data.analyze }),
            h(DraftPane, { item: item, app: app, data: data })
          )
      );
    }

    // ======================================================================
    // 任务清单
    // ======================================================================
    const REPORT_FORMATS = [
      { value: 'excel', label: 'Excel' },
      { value: 'markdown', label: 'Markdown' },
      { value: 'json', label: 'JSON' }
    ];

    function ReportPage(props) {
      const app = props.app;
      const config = app.config;
      const [report, setReport] = useState(null);
      const [from, setFrom] = useState(today(-6));
      const [to, setTo] = useState(today(0));
      const [perDay, setPerDay] = useState((config && config.config && config.config.perDayTasks) || 5);
      const [loaded, setLoaded] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [op, setOp] = useState({ generating: false, exporting: '', regenerating: '', saving: false });
      const [editing, setEditing] = useState(null);
      const [draft, setDraft] = useState({ title: '', content: '' });
      const guardRef = useRef(null);
      if (!guardRef.current) guardRef.current = createLatestGuard();

      useEffect(() => {
        const accept = guardRef.current();
        call('latestReport')
          .then((data) => {
            if (!accept()) return;
            if (data) setReport(data);
            setLoaded(true);
          })
          .catch((loadError) => {
            if (!accept()) return;
            setError(errorText(loadError));
            setLoaded(true);
          });
      }, []);

      const generate = async () => {
        setOp((prev) => Object.assign({}, prev, { generating: true }));
        setError('');
        setNotice('');
        try {
          const data = await call('generateReport', { from: from, to: to, perDay: Number(perDay), includeWeekend: false });
          setReport(data);
          setNotice('已按 ' + from + ' ~ ' + to + ' 生成任务清单（不沿用消息关键词/类型筛选）。');
          app.notify({ tone: 'success', text: '任务清单已生成' });
        } catch (genError) {
          setError(errorText(genError));
          app.notify({ tone: 'error', text: '生成任务清单失败' });
        } finally {
          setOp((prev) => Object.assign({}, prev, { generating: false }));
        }
      };

      const regenerateDay = async (day) => {
        if (!report) return;
        setOp((prev) => Object.assign({}, prev, { regenerating: day }));
        setError('');
        setNotice('');
        try {
          const data = await call('regenerateReportDay', { reportId: report.id, day: day });
          setReport(data);
          setNotice('已重新生成 ' + day + ' 的任务。');
        } catch (regenError) {
          setError(errorText(regenError));
        } finally {
          setOp((prev) => Object.assign({}, prev, { regenerating: '' }));
        }
      };

      useEffect(() => {
        app.setDirty('report-edit', Boolean(editing));
        return () => app.setDirty('report-edit', false);
      }, [editing, app]);

      const startEdit = (item) => {
        setEditing(item.id);
        setDraft({ title: item.title, content: item.content });
        setError('');
      };

      const saveEdit = async (item) => {
        if (!editing) return;
        setOp((prev) => Object.assign({}, prev, { saving: true }));
        setError('');
        try {
          const data = await call('updateReportItem', { itemId: item.id, patch: { title: draft.title, content: draft.content } });
          setReport(data);
          setEditing(null);
          app.notify({ tone: 'success', text: '任务条目已保存' });
        } catch (saveError) {
          setError('保存失败：' + errorText(saveError) + '（修改仍在编辑框中）');
        } finally {
          setOp((prev) => Object.assign({}, prev, { saving: false }));
        }
      };

      const exportAs = async (format) => {
        if (!report) return;
        setOp((prev) => Object.assign({}, prev, { exporting: format }));
        setError('');
        setNotice('');
        try {
          const result = await call('exportReport', { reportId: report.id, format: format });
          setNotice('已导出到 ' + (result && result.path ? result.path : '未知路径'));
        } catch (exportError) {
          setError('导出失败：' + errorText(exportError));
        } finally {
          setOp((prev) => Object.assign({}, prev, { exporting: '' }));
        }
      };

      /** 导出排查结论明细：不动任务清单生成逻辑，独立材料供核对与归档。 */
      const exportConclusions = async (format) => {
        const from = String(form.from || (report && report.fromDate) || '');
        const to = String(form.to || (report && report.toDate) || from);
        if (!from) {
          setError('先选好日期区间再导出排查结论');
          return;
        }
        setOp((prev) => Object.assign({}, prev, { exporting: 'conclusion-' + format }));
        setError('');
        setNotice('');
        try {
          const result = await call('exportConclusions', { from: from, to: to, format: format });
          setNotice('已导出 ' + ((result && result.count) || 0) + ' 条排查结论到 ' + (result && result.path ? result.path : '未知路径'));
        } catch (exportError) {
          setError('导出排查结论失败：' + errorText(exportError));
        } finally {
          setOp((prev) => Object.assign({}, prev, { exporting: '' }));
        }
      };

      const days = report && report.days ? Object.keys(report.days).sort() : [];
      const total = report && Array.isArray(report.items) ? report.items.length : 0;

      return h('div', { className: 'epcp-pageScroll' },
        h('div', { className: 'epcp-pageHead' },
          h('div', null,
            h('h1', { className: 'epcp-pageTitle' }, '任务清单'),
            h('p', { className: 'epcp-pageSub' }, '按真实参与记录整理我做过什么，用于工时填报；与待办状态相互独立。')
          ),
          h('div', { className: 'epcp-pageHeadActions' },
            h(Button, {
              variant: 'primary',
              icon: 'sparkles',
              loading: op.generating,
              busyText: '生成中…',
              disabled: !loaded,
              onClick: generate
            }, '生成任务清单'),
            report
              ? REPORT_FORMATS.map((format) => h(Button, {
                key: format.value,
                size: 'sm',
                icon: 'download',
                loading: op.exporting === format.value,
                busyText: '导出中',
                onClick: () => exportAs(format.value),
                title: '导出为 ' + format.label
              }, format.label))
              : null,
            h(Button, {
              size: 'sm',
              icon: 'audit',
              loading: op.exporting === 'conclusion-markdown',
              busyText: '导出中',
              onClick: () => exportConclusions('markdown'),
              title: '把当前区间的排查结论导出为明细文档（问题定位 / 原因 / 方案 / 证据）'
            }, '导出排查结论')
          )
        ),
        h('div', { className: 'epcp-filters', style: { border: '1px solid var(--epcp-border)', borderRadius: '8px', padding: '12px', marginBottom: '12px', background: 'var(--epcp-surface)' } },
          h('div', { className: 'epcp-row' },
            h('label', { className: 'epcp-field' },
              h('span', { className: 'epcp-fieldLabel' }, '日期区间'),
              h('span', { className: 'epcp-row' },
                h('input', {
                  className: 'epcp-input',
                  type: 'date',
                  'aria-label': '起始日期',
                  value: from,
                  onChange: (event) => setFrom(event.target.value)
                }),
                h('span', { className: 'epcp-meta' }, '至'),
                h('input', {
                  className: 'epcp-input',
                  type: 'date',
                  'aria-label': '结束日期',
                  value: to,
                  onChange: (event) => setTo(event.target.value)
                })
              )
            ),
            h('label', { className: 'epcp-field' },
              h('span', { className: 'epcp-fieldLabel' }, '每天条数'),
              h('select', {
                className: 'epcp-select',
                value: perDay,
                onChange: (event) => setPerDay(event.target.value)
              }, [4, 5, 6].map((count) => h('option', { key: count, value: count }, count + ' 条')))
            ),
            h('p', { className: 'epcp-meta', style: { maxWidth: '420px' } },
              '按该日期区间内我参与的消息生成，不沿用消息页的关键词/类型筛选；当前接口按工作日生成。'
            )
          )
        ),
        error ? h(InlineAlert, { tone: 'error', title: '操作失败' }, error) : null,
        notice ? h('div', { className: 'epcp-notice' }, h(InlineAlert, { tone: 'success' }, notice)) : null,
        report
          ? h('div', { className: 'epcp-card', style: { marginTop: '12px' } },
            h('div', { className: 'epcp-cardHead' },
              h('span', { className: 'epcp-cardTitle' }, '当前清单'),
              h(Badge, { tone: 'brand' }, '第 ' + report.version + ' 版'),
              h(Badge, null, report.fromDate + ' ~ ' + report.toDate),
              h(Badge, null, total + ' 条'),
              h(Badge, { tone: report.status === 'ready' ? 'success' : 'neutral' }, report.status === 'ready' ? '已生成' : report.status),
              h('span', { className: 'epcp-grow', style: { flex: 1 } }),
              h('span', { className: 'epcp-meta' }, '生成于 ' + fmtTime(report.createdAt))
            )
          )
          : loaded
            ? h(EmptyState, {
              icon: 'report',
              title: '还没有任务清单',
              description: '选择日期区间后点「生成任务清单」；生成后可逐条编辑并导出为工时材料。'
            })
            : h(Skeleton, { rows: 5, label: '正在读取最近一份清单…' }),
        days.map((day) => {
          const items = report.days[day] || [];
          const overtime = items.some((item) => item.overtime);
          return h('div', { key: day, className: 'epcp-dayGroup' },
            h('div', { className: 'epcp-dayGroupHead' },
              h('span', { className: 'epcp-dayTitle' }, dayText(day)),
              h('span', { className: 'epcp-dayCount' }, items.length + ' 条'),
              overtime ? h(Badge, { tone: 'warning' }, '加班/周末') : null,
              h('span', { className: 'epcp-dayActions' },
                h(Button, {
                  size: 'sm',
                  icon: 'sync',
                  loading: op.regenerating === day,
                  busyText: '生成中',
                  onClick: () => regenerateDay(day)
                }, '重新生成这天')
              )
            ),
            h('div', { className: 'epcp-tableWrap' },
              h('table', { className: 'epcp-table' },
                h('caption', { className: 'epcp-srOnly' }, dayText(day) + ' 的任务'),
                h('thead', null,
                  h('tr', null,
                    h('th', { className: 'is-num', scope: 'col' }, '序号'),
                    h('th', { scope: 'col', style: { width: '260px' } }, '任务名称'),
                    h('th', { className: 'is-source', scope: 'col' }, '来源'),
                    h('th', { scope: 'col' }, '工作内容'),
                    h('th', { scope: 'col', style: { width: '88px' } }, '状态'),
                    h('th', { className: 'is-ops', scope: 'col' }, '操作')
                  )
                ),
                h('tbody', null,
                  items.map((item) => h(React.Fragment, { key: item.id },
                    h('tr', null,
                      h('td', { className: 'is-num' }, String(item.seq).padStart(2, '0')),
                      h('td', null, item.title),
                      h('td', { className: 'is-source' },
                        h('div', {
                          className: 'epcp-sourceCell',
                          title: (item.sources || []).map((source) => source.label).join('\n') || item.sourceLabel || '来源待核对'
                        },
                          h('span', null, (item.sources && item.sources[0] && item.sources[0].label) || item.sourceLabel || '来源待核对'),
                          item.sources && item.sources.length > 1
                            ? h('span', { className: 'epcp-sourceMore' }, '等 ' + item.sources.length + ' 个来源')
                            : null
                        )
                      ),
                      h('td', null, h('div', { style: { whiteSpace: 'pre-wrap' } }, item.content)),
                      h('td', null, item.edited ? h(Badge, { tone: 'brand' }, '已编辑') : h(Badge, null, '已生成')),
                      h('td', { className: 'is-ops' },
                        h(Button, {
                          size: 'sm',
                          variant: 'ghost',
                          onClick: () => (editing === item.id ? setEditing(null) : startEdit(item))
                        }, editing === item.id ? '收起' : '编辑')
                      )
                    ),
                    editing === item.id
                      ? h('tr', null,
                        h('td', { colSpan: 6 },
                          h('div', { className: 'epcp-inlineEdit' },
                            h('label', { className: 'epcp-field' },
                              h('span', { className: 'epcp-fieldLabel' }, '任务名称'),
                              h('input', {
                                className: 'epcp-input is-block',
                                value: draft.title,
                                onChange: (event) => setDraft(Object.assign({}, draft, { title: event.target.value }))
                              })
                            ),
                            h('label', { className: 'epcp-field' },
                              h('span', { className: 'epcp-fieldLabel' }, '工作内容'),
                              h('textarea', {
                                className: 'epcp-textarea',
                                style: { minHeight: '96px' },
                                value: draft.content,
                                onChange: (event) => setDraft(Object.assign({}, draft, { content: event.target.value }))
                              })
                            ),
                            h('div', { className: 'epcp-actions' },
                              h(Button, {
                                variant: 'primary',
                                size: 'sm',
                                loading: op.saving,
                                busyText: '保存中',
                                onClick: () => saveEdit(item)
                              }, '保存'),
                              h(Button, { size: 'sm', onClick: () => setEditing(null) }, '取消')
                            )
                          )
                        )
                      )
                      : null
                  ))
                )
              )
            )
          );
        })
      );
    }

    // ======================================================================
    // 审计
    // ======================================================================
    const AUDIT_ACTIONS = [
      { value: '', label: '全部动作' },
      { value: 'send.ok', label: '发送成功' },
      { value: 'send.fail', label: '发送失败' },
      { value: 'send.auto.skipped', label: '自动发送被拦截' },
      { value: 'todo.create', label: '生成待办' },
      { value: 'todo.dismiss', label: '忽略待办' },
      { value: 'case.analyze', label: '分析案件' },
      { value: 'settings.sensitiveWords', label: '修改敏感词' }
    ];
    const AUDIT_RESULTS = [
      { value: '', label: '全部结果' },
      { value: 'ok', label: '成功' },
      { value: 'fail', label: '失败' },
      { value: 'skip', label: '跳过' }
    ];

    function AuditPage() {
      const [rows, setRows] = useState([]);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [loadedAt, setLoadedAt] = useState(0);
      const [filter, setFilter] = useState({ from: '', to: '', action: '', result: '', keyword: '' });
      const [expanded, setExpanded] = useState('');
      const guardRef = useRef(null);
      if (!guardRef.current) guardRef.current = createLatestGuard();

      const load = useCallback(async () => {
        const accept = guardRef.current();
        setLoading(true);
        try {
          const data = await call('listAudit', {
            from: filter.from ? new Date(filter.from + 'T00:00:00').getTime() : undefined,
            to: filter.to ? new Date(filter.to + 'T23:59:59').getTime() : undefined,
            action: filter.action || undefined,
            limit: 300
          });
          if (!accept()) return;
          setRows(Array.isArray(data) ? data : []);
          setError('');
          setLoadedAt(Date.now());
        } catch (loadError) {
          if (accept()) setError(errorText(loadError));
        } finally {
          if (accept()) setLoading(false);
        }
      }, [filter.from, filter.to, filter.action]);

      useEffect(() => {
        load();
      }, [load]);

      const keyword = filter.keyword.trim().toLowerCase();
      const visible = rows.filter((row) => {
        if (filter.result && row.result !== filter.result) return false;
        if (!keyword) return true;
        const haystack = [row.action, row.target, row.operator, prettyJson(row.payload)].join(' ').toLowerCase();
        return haystack.indexOf(keyword) >= 0;
      });

      return h('div', { className: 'epcp-pageScroll' },
        h('div', { className: 'epcp-pageHead' },
          h('div', null,
            h('h1', { className: 'epcp-pageTitle' }, '审计'),
            h('p', { className: 'epcp-pageSub' }, '发送、草稿、扫描、忽略与配置变更都在这里留痕；当前显示最近 300 条。')
          ),
          h('div', { className: 'epcp-pageHeadActions' },
            h(Button, { icon: 'sync', loading: loading, busyText: '刷新中', onClick: load }, '刷新')
          )
        ),
        h('div', { className: 'epcp-filters', style: { border: '1px solid var(--epcp-border)', borderRadius: '8px', padding: '12px', marginBottom: '12px', background: 'var(--epcp-surface)' } },
          h('div', { className: 'epcp-row' },
            h('label', { className: 'epcp-field' },
              h('span', { className: 'epcp-fieldLabel' }, '时间区间'),
              h('span', { className: 'epcp-row' },
                h('input', {
                  className: 'epcp-input',
                  type: 'date',
                  'aria-label': '审计起始日期',
                  value: filter.from,
                  onChange: (event) => setFilter(Object.assign({}, filter, { from: event.target.value }))
                }),
                h('span', { className: 'epcp-meta' }, '至'),
                h('input', {
                  className: 'epcp-input',
                  type: 'date',
                  'aria-label': '审计结束日期',
                  value: filter.to,
                  onChange: (event) => setFilter(Object.assign({}, filter, { to: event.target.value }))
                })
              )
            ),
            h('label', { className: 'epcp-field' },
              h('span', { className: 'epcp-fieldLabel' }, '动作'),
              h('select', {
                className: 'epcp-select',
                value: filter.action,
                onChange: (event) => setFilter(Object.assign({}, filter, { action: event.target.value }))
              }, AUDIT_ACTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
            ),
            h('label', { className: 'epcp-field' },
              h('span', { className: 'epcp-fieldLabel' }, '结果'),
              h('select', {
                className: 'epcp-select',
                value: filter.result,
                onChange: (event) => setFilter(Object.assign({}, filter, { result: event.target.value }))
              }, AUDIT_RESULTS.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
            ),
            h('label', { className: 'epcp-field', style: { flex: '1 1 220px' } },
              h('span', { className: 'epcp-fieldLabel' }, '关键词（仅过滤已加载数据）'),
              h('input', {
                className: 'epcp-input is-block',
                type: 'search',
                value: filter.keyword,
                onChange: (event) => setFilter(Object.assign({}, filter, { keyword: event.target.value }))
              })
            )
          )
        ),
        error ? h(InlineAlert, {
          tone: 'error',
          title: '审计加载失败',
          actions: h(Button, { size: 'sm', icon: 'sync', onClick: load }, '重试')
        }, error) : null,
        loading && !rows.length ? h(Skeleton, { rows: 6, label: '正在读取审计记录…' }) : null,
        !loading && !error && !rows.length
          ? h(EmptyState, { icon: 'audit', title: '还没有审计记录', description: '发送、忽略或配置变更后，这里会留下可回查的记录。' })
          : null,
        rows.length
          ? h('div', null,
            h('p', { className: 'epcp-meta', style: { marginBottom: '8px' } },
              '当前显示 ' + visible.length + ' 条（本次加载 ' + rows.length + ' 条，加载于 ' + fmtClock(loadedAt) + '）'
            ),
            h('div', { className: 'epcp-tableWrap' },
              h('table', { className: 'epcp-table' },
                h('thead', null,
                  h('tr', null,
                    h('th', { className: 'is-time', scope: 'col' }, '时间'),
                    h('th', { className: 'is-action', scope: 'col' }, '动作'),
                    h('th', { scope: 'col' }, '对象'),
                    h('th', { className: 'is-result', scope: 'col' }, '结果'),
                    h('th', { scope: 'col', style: { width: '88px' } }, '操作者'),
                    h('th', { className: 'is-ops', scope: 'col' }, '详情')
                  )
                ),
                h('tbody', null,
                  visible.map((row) => {
                    const result = RESULT_META[row.result] || { label: row.result || '—', tone: 'neutral' };
                    const open = expanded === row.id;
                    return h(React.Fragment, { key: row.id },
                      h('tr', null,
                        h('td', { className: 'is-time' }, fmtTime(row.createdAt)),
                        h('td', null,
                          h('div', { className: 'epcp-strong' }, auditActionLabel(row.action)),
                          h('div', { className: 'epcp-mono epcp-meta' }, row.action)
                        ),
                        h('td', { className: 'epcp-mono' }, row.target || '—'),
                        h('td', null, h(Badge, { tone: result.tone }, result.label)),
                        h('td', null, row.operator || '—'),
                        h('td', { className: 'is-ops' },
                          h(Button, {
                            size: 'sm',
                            variant: 'ghost',
                            'aria-expanded': open ? 'true' : 'false',
                            onClick: () => setExpanded(open ? '' : row.id)
                          }, open ? '收起' : '展开')
                        )
                      ),
                      open
                        ? h('tr', null,
                          h('td', { colSpan: 6 },
                            h('div', { className: 'epcp-tableDetail' },
                              h('div', { className: 'epcp-actions', style: { marginBottom: '6px' } },
                                h('span', { className: 'epcp-meta' }, '完整 payload'),
                                h(Button, {
                                  size: 'sm',
                                  icon: 'copy',
                                  onClick: async () => {
                                    const ok = await copyText(prettyJson(row.payload));
                                    if (!ok) window.prompt('复制失败，请手动复制：', prettyJson(row.payload));
                                  }
                                }, '复制')
                              ),
                              h('pre', { className: 'epcp-payload' }, prettyJson(row.payload))
                            )
                          )
                        )
                        : null
                    );
                  })
                )
              )
            )
          )
          : null
      );
    }

    // ======================================================================
    // 设置
    // ======================================================================
    function SettingsPage(props) {
      const app = props.app;
      const cfg = app.config;
      const fields = (cfg && Array.isArray(cfg.fields)) ? cfg.fields : [];
      const valuesKey = cfg && cfg.values ? JSON.stringify(cfg.values) : '';
      const [form, setForm] = useState({});
      const [base, setBase] = useState({});
      const [saving, setSaving] = useState(false);
      const [message, setMessage] = useState(null);
      const [words, setWords] = useState('');
      const [savedWords, setSavedWords] = useState('');
      const [wordState, setWordState] = useState({ saving: false, message: '', tone: 'info' });
      const [catalog, setCatalog] = useState(null);
      // 「人员与项目」卡片：独立于上方 form/base 保存，读写的是 projects[].members 同一份数据
      const memberKey = cfg && Array.isArray(cfg.memberBindings) ? JSON.stringify(cfg.memberBindings) : '';
      const [memberSync, setMemberSync] = useState(null);
      const [memberDraft, setMemberDraft] = useState(null);
      const [memberSaving, setMemberSaving] = useState(false);
      const [memberMessage, setMemberMessage] = useState(null);
      const [newMember, setNewMember] = useState({ projectId: '', name: '', userId: '', aliases: '' });

      const toForm = (values, list) => {
        const next = {};
        for (const field of list) {
          const value = values ? values[field.key] : '';
          next[field.key] = field.type === 'json'
            ? JSON.stringify(value == null ? [] : value, null, 2)
            : (value == null ? '' : String(value));
        }
        return next;
      };

      useEffect(() => {
        if (!valuesKey) return;
        const next = toForm(JSON.parse(valuesKey), (cfg && cfg.fields) || []);
        setForm(next);
        setBase(next);
      }, [valuesKey]);

      /** 人员绑定统一字段顺序，便于用 JSON 比较判断「有没有未保存修改」。 */
      const normalizeMembers = (list) => (Array.isArray(list) ? list : []).map((item) => ({
        projectId: String((item && item.projectId) || ''),
        userId: String((item && item.userId) || ''),
        name: String((item && (item.name || item.label)) || ''),
        aliases: Array.isArray(item && item.aliases) ? item.aliases.map((alias) => String(alias || '')).filter(Boolean) : []
      }));

      useEffect(() => {
        if (!memberKey) return;
        const list = normalizeMembers(JSON.parse(memberKey));
        setMemberSync(list);
        setMemberDraft(normalizeMembers(list));
      }, [memberKey]);

      const wordsText = cfg && Array.isArray(cfg.sensitiveWords) ? cfg.sensitiveWords.join('、') : '';
      useEffect(() => {
        if (!cfg || !Array.isArray(cfg.sensitiveWords)) return;
        setWords(wordsText);
        setSavedWords(wordsText);
      }, [wordsText]);

      useEffect(() => {
        let alive = true;
        call('llmCatalog')
          .then((data) => { if (alive) setCatalog(data); })
          .catch(() => { /* 模型目录拿不到时退回手填 */ });
        return () => { alive = false; };
      }, []);

      const dirty = JSON.stringify(form) !== JSON.stringify(base);
      const wordsDirty = words !== savedWords;
      const memberDirty = JSON.stringify(memberDraft) !== JSON.stringify(memberSync);

      useEffect(() => {
        app.setDirty('settings', dirty || wordsDirty || memberDirty);
        return () => app.setDirty('settings', false);
      }, [dirty, wordsDirty, memberDirty, app]);

      const setField = (key, value) => setForm((prev) => Object.assign({}, prev, { [key]: value }));

      const save = async () => {
        const payload = {};
        for (const field of fields) {
          const raw = form[field.key];
          if (field.type === 'number' && String(raw == null ? '' : raw).trim() === '') continue;
          if (field.type === 'json') {
            try {
              payload[field.key] = JSON.parse(String(raw == null ? '[]' : raw));
            } catch {
              setMessage({ tone: 'error', text: field.label + ' 不是合法 JSON，请检查后再保存' });
              return;
            }
          } else {
            payload[field.key] = raw;
          }
        }
        setSaving(true);
        setMessage(null);
        try {
          const result = await call('updateConfig', { values: payload });
          if (result && result.ok === false) {
            setMessage({ tone: 'error', text: result.error || '保存失败' });
            return;
          }
          const restart = (result && result.restart) || [];
          setMessage({
            tone: restart.length ? 'warning' : 'success',
            text: restart.length
              ? '已保存；' + restart.join('、') + ' 需要重载插件后生效'
              : '配置已保存并立即生效 · ' + fmtClock(Date.now())
          });
          if (app.refreshConfig) await app.refreshConfig();
        } catch (error) {
          setMessage({ tone: 'error', text: '保存失败：' + errorText(error) });
        } finally {
          setSaving(false);
        }
      };

      const saveWords = async () => {
        if (!cfg) return;
        const list = words.split(/[、,，\s]+/).map((word) => word.trim()).filter(Boolean);
        if (!list.length) {
          setWordState({ saving: false, message: '敏感词不能为空：清空会让自动发送失去保护', tone: 'error' });
          return;
        }
        setWordState({ saving: true, message: '正在保存…', tone: 'info' });
        try {
          await call('updateSensitiveWords', { words: list });
          const text = list.join('、');
          setWords(text);
          setSavedWords(text);
          setWordState({ saving: false, message: '已保存 ' + list.length + ' 个敏感词 · ' + fmtClock(Date.now()), tone: 'success' });
        } catch (saveError) {
          setWordState({ saving: false, message: '保存失败：' + errorText(saveError), tone: 'error' });
        }
      };

      /** 解析别名输入：支持中英文逗号、顿号、分号与空格分隔。 */
      const parseAliases = (text) => String(text || '')
        .split(/[,，、;；\s]+/)
        .map((alias) => alias.trim())
        .filter(Boolean)
        .slice(0, 5);

      const addMember = () => {
        const projects = Array.isArray(cfg && cfg.projects) ? cfg.projects : [];
        const projectId = projects.some((project) => project.id === newMember.projectId)
          ? newMember.projectId
          : (projects[0] ? projects[0].id : '');
        if (!projectId) {
          app.notify({ tone: 'warning', text: '还没有配置项目，先到「项目映射与追问模板」里添加' });
          return;
        }
        const typed = String(newMember.name || '').trim();
        if (!typed) {
          app.notify({ tone: 'warning', text: '先填姓名或 userId' });
          return;
        }
        // 纯 ASCII 标识符按 userId 记，其余按姓名记；两者都参与人员命中
        const userId = /^[A-Za-z0-9_.@:\-]+$/.test(typed) ? typed : '';
        const key = typed.toLowerCase();
        const draft = Array.isArray(memberDraft) ? memberDraft : [];
        const duplicated = draft.some((item) => item.projectId === projectId
          && (String(item.userId || '').toLowerCase() === key || String(item.name || '').toLowerCase() === key));
        if (duplicated) {
          app.notify({ tone: 'warning', text: '「' + typed + '」在这个项目里已经配过了' });
          return;
        }
        setMemberDraft(draft.concat([{
          projectId: projectId,
          userId: userId,
          name: typed,
          aliases: parseAliases(newMember.aliases)
        }]));
        setMemberMessage(null);
        setNewMember({ projectId: projectId, name: '', userId: '', aliases: '' });
      };

      const removeMember = (index) => {
        setMemberDraft((prev) => (Array.isArray(prev) ? prev.filter((item, at) => at !== index) : prev));
        setMemberMessage(null);
      };

      const resetMembers = () => {
        setMemberDraft(normalizeMembers(memberSync));
        setMemberMessage(null);
      };

      const saveMembers = async () => {
        if (memberSaving) return;
        const draft = Array.isArray(memberDraft) ? memberDraft : [];
        setMemberSaving(true);
        setMemberMessage(null);
        try {
          const result = await call('saveMemberBindings', {
            bindings: draft.map((item) => ({
              projectId: item.projectId,
              userId: item.userId,
              name: item.name,
              aliases: item.aliases
            }))
          });
          const list = normalizeMembers(Array.isArray(result && result.bindings) ? result.bindings : draft);
          setMemberSync(list);
          setMemberDraft(normalizeMembers(list));
          const count = Number(result && result.count);
          const updated = Number(result && result.backfill && result.backfill.updated) || 0;
          app.notify({
            tone: 'success',
            text: '已保存 ' + (Number.isFinite(count) ? count : list.length) + ' 条人员绑定'
              + (updated ? '，并重算了 ' + updated + ' 个事项的项目归属' : '')
          });
          await app.refreshConfig();
        } catch (error) {
          setMemberMessage({ tone: 'error', text: '保存失败：' + errorText(error) });
        } finally {
          setMemberSaving(false);
        }
      };

      const runtime = (cfg && cfg.config) || {};
      const bridge = (app.status && app.status.bridge) || {};
      const patch = (app.status && app.status.patch) || {};
      const llm = (app.status && app.status.llm) || {};
      const paths = (cfg && cfg.paths) || {};
      const groupFields = (group) => fields.filter((field) => field.group === group);
      const groupDirty = (group) => groupFields(group).some((field) => form[field.key] !== base[field.key]);

      const catalogGroups = () => (catalog && Array.isArray(catalog.groups)) ? catalog.groups : [];

      const providerOptions = () => {
        const list = [{ value: '', label: '跟随 DSH 默认模型（不固定）' }];
        for (const group of catalogGroups()) {
          list.push({ value: group.id, label: group.name + '（' + (group.models || []).length + ' 个模型）' });
        }
        const current = String(form.llmProvider || '');
        if (current && !list.some((item) => item.value === current)) {
          list.push({ value: current, label: current + '（当前值，未在 DSH 中找到）' });
        }
        return list;
      };

      const modelOptions = () => {
        const providerId = String(form.llmProvider || '');
        if (!providerId) return [{ value: '', label: '先选择模型提供方' }];
        const list = [];
        for (const group of catalogGroups()) {
          if (providerId && group.id !== providerId) continue;
          for (const model of group.models || []) {
            list.push({
              value: model.id,
              label: providerId ? model.name : group.name + ' / ' + model.name
            });
          }
        }
        const current = String(form.llmModel || '');
        if (current && !list.some((item) => item.value === current)) {
          list.push({ value: current, label: current + '（当前值，未在 DSH 中找到）' });
        }
        return list;
      };

      const effortOptions = () => {
        const providerId = String(form.llmProvider || '');
        const modelId = String(form.llmModel || '');
        const group = catalogGroups().find((item) => item.id === providerId);
        const model = group && (group.models || []).find((item) => item.id === modelId);
        if (model && Array.isArray(model.efforts) && model.efforts.length) {
          return model.efforts.map((effort) => ({ value: effort.id, label: effort.name || effort.id }));
        }
        return [
          { value: 'none', label: 'none（不推理）' },
          { value: 'low', label: 'low' },
          { value: 'medium', label: 'medium' },
          { value: 'high', label: 'high' }
        ];
      };

      const renderModelSelect = (field) => {
        const options = field.key === 'llmProvider' ? providerOptions() : modelOptions();
        const value = String(form[field.key] == null ? '' : form[field.key]);
        return h('select', {
          className: 'epcp-select',
          value: value,
          disabled: field.key === 'llmModel' && !String(form.llmProvider || ''),
          onChange: (event) => {
            const next = event.target.value;
            if (field.key === 'llmProvider') {
              // 换提供方时自动带出该提供方的第一个模型，避免「有提供方无模型」的无效组合
              const group = catalogGroups().find((item) => item.id === next);
              const firstModel = group && group.models && group.models[0] ? group.models[0].id : '';
              setForm((prev) => Object.assign({}, prev, { llmProvider: next, llmModel: next ? firstModel : '' }));
            } else {
              setField(field.key, next);
            }
          }
        }, options.map((option) => h('option', { key: option.value, value: option.value }, option.label)));
      };

      const modelDefaultText = () => {
        const selection = catalog && catalog.default;
        if (!selection) return null;
        return h('p', { className: 'epcp-meta' }, 'DSH 当前默认：' + selection.provider + ' / ' + selection.model
          + (selection.reasoningEffort ? ' · ' + selection.reasoningEffort : ''));
      };

      const renderField = (field) => {
        const value = form[field.key];
        const changed = value !== base[field.key];
        const label = h('span', { className: 'epcp-fieldLabel' },
          field.label,
          field.restart ? h(Badge, { tone: 'neutral' }, '需重载') : null,
          changed ? h(Badge, { tone: 'warning' }, '已改') : null
        );
        let control = null;
        if (field.key === 'llmProvider' || field.key === 'llmModel') {
          control = renderModelSelect(field);
        } else if (field.key === 'llmReasoningEffort') {
          const efforts = effortOptions();
          control = h('select', {
            className: 'epcp-select',
            value: String(value == null ? '' : value),
            onChange: (event) => setField(field.key, event.target.value)
          }, efforts.map((option) => h('option', { key: option.value, value: option.value }, option.label)));
        } else if (field.type === 'boolean') {
          const on = String(value) === 'true' || value === true;
          control = h('label', { className: 'epcp-row' },
            h('input', { type: 'checkbox', checked: on, onChange: (event) => setField(field.key, event.target.checked) }),
            h('span', { className: 'epcp-meta' }, on ? '开启' : '关闭')
          );
        } else if (field.type === 'select') {
          control = h('select', {
            className: 'epcp-select',
            value: String(value == null ? '' : value),
            onChange: (event) => setField(field.key, event.target.value)
          }, (field.options || []).map((option) => h('option', { key: option, value: option }, option)));
        } else if (field.type === 'json') {
          control = h('textarea', {
            className: 'epcp-textarea epcp-mono',
            style: { minHeight: '170px' },
            value: String(value == null ? '' : value),
            onChange: (event) => setField(field.key, event.target.value)
          });
        } else {
          control = h('input', {
            className: 'epcp-input',
            type: field.type === 'number' ? 'number' : 'text',
            value: String(value == null ? '' : value),
            placeholder: field.placeholder || '',
            onChange: (event) => setField(field.key, event.target.value)
          });
        }
        return h('div', { className: 'epcp-field', key: field.key },
          label,
          control,
          field.help ? h('p', { className: 'epcp-meta' }, field.help) : null
        );
      };

      const GROUP_META = {
        path: ['连接与位置', '客户端、MCP 地址与数据存放位置。留空表示按默认规则自动探测。'],
        model: ['模型路由', '选项直接来自 DSH 当前配置的模型目录；提供方与模型都选「跟随默认」时，插件用 DSH 里选中的默认模型。'],
        rhythm: ['同步与分析节奏', '同步间隔决定多久拉一次新消息，分析间隔决定队列多久消费一次；改完下一轮生效。'],
        item: ['事项判定阈值', '回看窗口、私聊静默与无活动归档天数，改动立刻影响后续分析。'],
        report: ['任务清单', '每天生成的工时口径任务条数，以及是否包含周末。'],
        auto: ['自动追问、排查闭环与解决复核', '固定模板追问只对无敏感词、未超频的同事会话生效。排查闭环：信息不足时按「排查追问发送方式」自动发追问（仅私聊）或停在面板等人工确认；达到轮次上限自动停轮；追问超时只提醒不关闭。解决复核：短确认消息（"好了""解决了"）会被强制送模型判定；定时批量复核只处理会话有新消息的事项，达标自动完成（可恢复），不达标标记"疑似已解决"。'],
        data: ['项目映射与追问模板', 'JSON 数组。项目映射决定代码检索范围；模板决定自动追问能发哪些固定文案。项目映射的每项可加 members 数组（填姓名、姓名别名或 userId），该人员私聊或所在群聊的问题会默认归属该项目，并决定办理时的代码检索范围。']
      };

      const card = (group, extra) => {
        const list = groupFields(group);
        if (!list.length) return null;
        const meta = GROUP_META[group] || [group, ''];
        return h('section', { className: 'epcp-card', key: group },
          h('div', { className: 'epcp-cardHead' },
            h('h2', { className: 'epcp-cardTitle' }, meta[0]),
            groupDirty(group) ? h(Badge, { tone: 'warning' }, '未保存修改') : null
          ),
          meta[1] ? h('p', { className: 'epcp-cardDesc' }, meta[1]) : null,
          list.map(renderField),
          extra || null
        );
      };

      /** 人员与项目：项目 ↔ 人员的增删改，写回 projects[].members 同一份数据。 */
      const renderMemberCard = () => {
        if (!cfg || !Array.isArray(cfg.memberBindings)) return null;
        const projects = Array.isArray(cfg.projects) ? cfg.projects : [];
        const draft = Array.isArray(memberDraft) ? memberDraft : [];
        const byMemberOff = (cfg.values && cfg.values.projectByMember === false) || form.projectByMember === 'false';
        const currentProjectId = projects.some((project) => project.id === newMember.projectId)
          ? newMember.projectId
          : (projects[0] ? projects[0].id : '');
        const groups = [];
        const groupAt = {};
        for (const item of draft) {
          const projectId = String(item.projectId || '');
          if (!groupAt[projectId]) {
            groupAt[projectId] = { id: projectId, items: [] };
            groups.push(groupAt[projectId]);
          }
          groupAt[projectId].items.push(item);
        }
        const memberChip = (item) => {
          const label = item.name || item.userId || '未命名';
          const index = draft.indexOf(item);
          return h('span', {
            key: label + '|' + (item.userId || '') + '|' + index,
            className: 'epcp-row',
            style: { gap: '2px' },
            title: item.aliases.length ? '别名：' + item.aliases.join('、') : undefined
          },
            h(Badge, null, label),
            item.userId && item.userId !== label ? h('span', { className: 'epcp-mono epcp-meta' }, '· ' + item.userId) : null,
            h(IconButton, {
              size: 'sm',
              icon: 'trash',
              label: '移除「' + label + '」',
              onClick: () => removeMember(index)
            })
          );
        };
        return h('section', { className: 'epcp-card' },
          h('div', { className: 'epcp-cardHead' },
            h('h2', { className: 'epcp-cardTitle' }, '人员与项目'),
            memberDirty ? h(Badge, { tone: 'warning' }, '未保存修改') : null
          ),
          h('p', { className: 'epcp-cardDesc' }, '给项目配上人员：这个人的私聊、以及包含他的群聊里提的问题，会默认算作该项目的事情，办理时直接检索该项目代码。'),
          byMemberOff
            ? h(InlineAlert, { tone: 'warning' }, '当前关闭了「按人员归属项目」（在「事项判定阈值」卡片里开启后才会生效）。')
            : null,
          groups.length
            ? h('div', { className: 'epcp-section', style: { gap: '10px' } },
              groups.map((group) => h('div', { key: 'mg-' + group.id, className: 'epcp-section' },
                h('div', { className: 'epcp-sectionTitle' },
                  projectName(projects, group.id),
                  h(Badge, null, group.items.length + ' 人')
                ),
                h('div', { className: 'epcp-row' }, group.items.map(memberChip))
              ))
            )
            : (Array.isArray(memberDraft)
              ? h('p', { className: 'epcp-meta' }, '还没有配置人员。加上之后，这个人的私聊和所在群聊的问题会自动归到这个项目。')
              : null),
          h('div', { className: 'epcp-row' },
            h('select', {
              className: 'epcp-select',
              value: currentProjectId,
              'aria-label': '选择项目',
              onChange: (event) => setNewMember(Object.assign({}, newMember, { projectId: event.target.value }))
            }, projects.length
              ? projects.map((project) => h('option', { key: project.id, value: project.id }, project.name))
              : h('option', { key: '', value: '' }, '还没有配置项目')),
            h('input', {
              className: 'epcp-input',
              type: 'text',
              placeholder: '姓名或 userId',
              value: newMember.name,
              'aria-label': '姓名或 userId',
              onChange: (event) => setNewMember(Object.assign({}, newMember, { name: event.target.value }))
            }),
            h('input', {
              className: 'epcp-input',
              type: 'text',
              placeholder: '别名，可空，多个用逗号分隔',
              value: newMember.aliases,
              'aria-label': '别名',
              onChange: (event) => setNewMember(Object.assign({}, newMember, { aliases: event.target.value }))
            }),
            h(Button, { icon: 'plus', onClick: addMember }, '添加')
          ),
          h('div', { className: 'epcp-actions' },
            h(Button, {
              variant: 'primary',
              icon: 'save',
              loading: memberSaving,
              busyText: '保存中',
              disabled: !memberDirty || memberSaving,
              onClick: saveMembers
            }, '保存人员配置'),
            h(Button, { size: 'md', icon: 'restore', disabled: !memberDirty || memberSaving, onClick: resetMembers }, '撤销')
          ),
          memberMessage ? h(InlineAlert, { tone: memberMessage.tone === 'error' ? 'error' : 'warning' }, memberMessage.text) : null,
          h('p', { className: 'epcp-meta' }, '保存后立刻按新配置重算存量事项的项目归属；这里改的和「项目映射」里的 members 是同一份数据。')
        );
      };

      return h('div', { className: 'epcp-pageScroll' },
        h('div', { className: 'epcp-pageHead' },
          h('div', null,
            h('h1', { className: 'epcp-pageTitle' }, '设置'),
            h('p', { className: 'epcp-pageSub' }, '换一台机器或换一个人用，改这里即可；路径类改动会提示是否要重载插件。')
          )
        ),
        !cfg ? h(Skeleton, { rows: 6, label: '正在加载配置…' }) : null,
        cfg
          ? h('div', null,
            h('section', { className: 'epcp-card' },
              h('div', { className: 'epcp-cardHead' },
                h('h2', { className: 'epcp-cardTitle' }, '运行状态'),
                h(Badge, { tone: bridge.ok ? 'success' : 'danger' }, bridge.ok ? '客户端已连接' : '客户端未连接'),
                h(Badge, { tone: llm.available ? 'success' : 'warning' }, llm.available ? '模型可用' : '模型不可用'),
                h(Badge, { tone: patch.applied === true ? 'success' : 'neutral' }, '发送补丁：' + (patch.message || '未知'))
              ),
              h(DescriptionList, {
                items: [
                  { label: '实际数据目录', value: paths.dataDir || '—' },
                  { label: '实际数据库', value: paths.dbPath || '—' },
                  { label: '探测到的客户端', value: paths.clientDir || '未找到安装目录' },
                  { label: '探测到的配置文件', value: paths.settingPath || '未找到 setting_rong.json' },
                  { label: '模型路由', value: llm.provider ? llm.provider + ' / ' + llm.model + (llm.pinned ? ' · 固定' : ' · 跟随默认') : '跟随 DSH 默认' },
                  { label: '本地消息量', value: app.status ? String(app.status.msgCount) + ' 条' : '—' },
                  { label: '最近同步', value: app.status && app.status.lastSyncAt ? fmtTime(app.status.lastSyncAt) : '从未同步' }
                ]
              })
            ),
            card('path'),
            card('model', modelDefaultText()),
            card('rhythm'),
            card('item'),
            card('report'),
            card('auto'),
            renderMemberCard(),
            card('data'),
            h('section', { className: 'epcp-card' },
              h('div', { className: 'epcp-cardHead' },
                h('h2', { className: 'epcp-cardTitle' }, '自动发送保护：敏感词'),
                wordsDirty ? h(Badge, { tone: 'warning' }, '未保存修改') : null
              ),
              h('p', { className: 'epcp-cardDesc' }, '正文命中任一敏感词时，自动追问会转人工确认；这一层保护不能关闭。'),
              h('label', { className: 'epcp-field' },
                h('span', { className: 'epcp-fieldLabel' }, '敏感词（用顿号、逗号或空格分隔）'),
                h('textarea', {
                  className: 'epcp-textarea',
                  style: { minHeight: '96px' },
                  value: words,
                  onChange: (event) => setWords(event.target.value)
                })
              ),
              h('div', { className: 'epcp-actions' },
                h(Button, {
                  variant: 'primary',
                  icon: 'save',
                  loading: wordState.saving,
                  busyText: '保存中',
                  disabled: !wordsDirty,
                  onClick: saveWords
                }, '保存敏感词'),
                wordState.message ? h(InlineAlert, { tone: wordState.tone === 'success' ? 'success' : wordState.tone === 'error' ? 'error' : 'warning' }, wordState.message) : null
              )
            ),
            h('section', { className: 'epcp-card' },
              h('div', { className: 'epcp-cardHead' }, h('h2', { className: 'epcp-cardTitle' }, '保存'), h(Badge, null, dirty ? '有未保存修改' : '已同步')),
              h('div', { className: 'epcp-actions' },
                h(Button, {
                  variant: 'primary',
                  icon: 'save',
                  loading: saving,
                  busyText: '保存中',
                  disabled: !dirty || saving,
                  onClick: save
                }, '保存配置'),
                h(Button, { size: 'md', icon: 'restore', disabled: !dirty || saving, onClick: () => setForm(base) }, '放弃修改')
              ),
              message ? h(InlineAlert, { tone: message.tone === 'success' ? 'success' : message.tone === 'error' ? 'error' : 'warning' }, message.text) : null,
              h('p', { className: 'epcp-meta' }, '数据目录与数据库路径改完需要重载插件（停用再启用）才会切换；其余项保存后立即生效。')
            )
          )
          : null
      );
    }

    // ======================================================================
    // 对话框：忽略整个会话 / 导出 / 忽略规则 / 固定模板追问 / 发送前检查 / 离开确认
    // ======================================================================
    function DismissDialog(props) {
      const todo = props.dialog.todo;
      const work = props.work;
      const [days, setDays] = useState(7);
      const [reason, setReason] = useState('已处理');
      const [pending, setPending] = useState(false);
      const cancelRef = useRef(null);

      const confirm = async () => {
        setPending(true);
        const ok = await work.dismissTodo(todo, { days: days, reason: reason });
        setPending(false);
        if (ok) props.onClose();
      };

      return h(Modal, {
        title: '忽略整个会话',
        description: '只用于需要长期屏蔽整个联系人或群的高级场景；只忽略当前事项请直接点卡片上的「忽略」。',
        onClose: props.onClose,
        initialFocusRef: cancelRef,
        footer: [
          h(Button, { key: 'cancel', buttonRef: cancelRef, onClick: props.onClose, disabled: pending }, '取消'),
          h(Button, { key: 'confirm', variant: 'danger', loading: pending, busyText: '正在忽略…', onClick: confirm }, '确认忽略整个会话')
        ]
      },
        h(DescriptionList, {
          items: [
            { label: '对象', value: todo.title || '（无标题）' },
            { label: '范围', value: '整个会话「' + (todo.conversationTitle || todo.conversationId) + '」' }
          ]
        }),
        h(InlineAlert, { tone: 'info' },
          '有效期内，该会话的新消息不再生成待办；不会标记已读，也不会发送任何消息。已生成的这条待办会被标记为已忽略，可在「忽略规则」里恢复。'
        ),
        h('fieldset', { className: 'epcp-field', style: { border: 0, margin: 0, padding: 0 } },
          h('legend', { className: 'epcp-fieldLabel' }, '有效期'),
          h('div', { className: 'epcp-actions', style: { gap: '16px' } },
            DISMISS_DAYS.map((option) => h('label', { key: option.value, className: 'epcp-check' },
              h('input', {
                type: 'radio',
                name: 'epcp-dismiss-days',
                checked: days === option.value,
                onChange: () => setDays(option.value)
              }),
              option.label
            ))
          )
        ),
        days === 0
          ? h(InlineAlert, { tone: 'warning' },
            '选择「永久」后，该会话之后的提醒会一直不生成，除非你到「忽略规则」里撤销。默认建议使用 7 天。')
          : null,
        h('label', { className: 'epcp-field' },
          h('span', { className: 'epcp-fieldLabel' }, '原因'),
          h('select', {
            className: 'epcp-select',
            value: reason,
            onChange: (event) => setReason(event.target.value)
          }, DISMISS_REASONS.map((item) => h('option', { key: item, value: item }, item)))
        )
      );
    }

    function filterSummary(work) {
      const filter = work.msgFilter;
      const parts = [];
      parts.push(filter.from + ' ~ ' + filter.to);
      if (filter.type === '1') parts.push('私聊');
      if (filter.type === '3') parts.push('群聊');
      if (filter.project !== 'all') parts.push('项目：' + projectName((work.projects || []), filter.project));
      if (filter.keyword.trim()) parts.push('关键词「' + filter.keyword.trim() + '」');
      if (filter.onlyMine) parts.push('仅我参与');
      if (filter.unreadOnly) parts.push('仅未读');
      return parts.join(' · ');
    }

    function ExportDialog(props) {
      const work = props.work;
      const [format, setFormat] = useState('excel');
      const [pending, setPending] = useState(false);
      const [error, setError] = useState('');
      const cancelRef = useRef(null);

      const run = async () => {
        setPending(true);
        setError('');
        const ok = await work.exportMessages(format);
        setPending(false);
        if (ok) props.onClose();
        else setError('导出没有完成，请查看提示后重试。');
      };

      return h(Modal, {
        title: '导出当前筛选结果',
        description: '导出内容与左侧列表当前筛选完全一致。',
        onClose: props.onClose,
        initialFocusRef: cancelRef,
        footer: [
          h(Button, { key: 'cancel', buttonRef: cancelRef, onClick: props.onClose, disabled: pending }, '取消'),
          h(Button, { key: 'go', variant: 'primary', icon: 'download', loading: pending, busyText: '导出中…', onClick: run }, '开始导出')
        ]
      },
        h(DescriptionList, {
          items: [
            { label: '筛选条件', value: filterSummary(work) },
            { label: '会话数量', value: '共 ' + work.cards.length + ' 个会话（与列表一致）' }
          ]
        }),
        h('fieldset', { className: 'epcp-field', style: { border: 0, margin: 0, padding: 0 } },
          h('legend', { className: 'epcp-fieldLabel' }, '导出格式'),
          h('div', { className: 'epcp-actions', style: { gap: '16px' } },
            [
              { value: 'excel', label: 'Excel（写入数据目录）' },
              { value: 'markdown', label: 'Markdown（下载）' },
              { value: 'json', label: 'JSON（下载）' }
            ].map((option) => h('label', { key: option.value, className: 'epcp-check' },
              h('input', {
                type: 'radio',
                name: 'epcp-export-format',
                checked: format === option.value,
                onChange: () => setFormat(option.value)
              }),
              option.label
            ))
          )
        ),
        error ? h(InlineAlert, { tone: 'error', title: '导出失败' }, error) : null,
        h('p', { className: 'epcp-meta' }, 'Excel 会写入数据目录并显示路径；Markdown / JSON 由浏览器下载，若被浏览器拦截会在此提示。')
      );
    }

    function SuppressionsDialog(props) {
      const [state, setState] = useState({ rows: [], loading: true, error: '', revoking: '' });
      const guardRef = useRef(null);
      if (!guardRef.current) guardRef.current = createLatestGuard();

      const load = useCallback(async () => {
        const accept = guardRef.current();
        setState((prev) => Object.assign({}, prev, { loading: true, error: '' }));
        try {
          const rows = await call('listSuppressions');
          if (!accept()) return;
          setState({ rows: Array.isArray(rows) ? rows : [], loading: false, error: '', revoking: '' });
        } catch (error) {
          if (accept()) setState((prev) => Object.assign({}, prev, { loading: false, error: errorText(error) }));
        }
      }, []);

      useEffect(() => {
        load();
      }, [load]);

      const revoke = async (row) => {
        setState((prev) => Object.assign({}, prev, { revoking: row.id }));
        try {
          const result = await call('deleteSuppression', { id: row.id });
          props.notify({
            tone: 'success',
            text: result && result.restoredTodoId ? '已撤销规则，对应事项已恢复待处理' : '已撤销忽略规则，后续消息会重新进入待办'
          });
          await load();
          if (props.onChanged) await props.onChanged();
          props.refreshStatus();
        } catch (error) {
          setState((prev) => Object.assign({}, prev, { revoking: '', error: errorText(error) }));
        }
      };

      return h(Modal, {
        title: '忽略规则',
        description: '这里列出会话级抑制和单事项忽略；撤销后对应事项会恢复，会话级规则不再拦截新消息。',
        size: 'wide',
        onClose: props.onClose,
        footer: [h(Button, { key: 'close', onClick: props.onClose }, '关闭')]
      },
        state.error ? h(InlineAlert, {
          tone: 'error',
          title: '规则加载失败',
          actions: h(Button, { size: 'sm', icon: 'sync', onClick: load }, '重试')
        }, state.error) : null,
        state.loading && !state.rows.length ? h(Skeleton, { rows: 4, label: '正在读取忽略规则…' }) : null,
        !state.loading && !state.error && !state.rows.length
          ? h(EmptyState, { icon: 'shield', title: '没有忽略规则', description: '忽略待办时会自动生成规则。' })
          : null,
        state.rows.length
          ? h('div', { className: 'epcp-tableWrap' },
            h('table', { className: 'epcp-table' },
              h('thead', null,
                h('tr', null,
                  h('th', { scope: 'col' }, '范围'),
                  h('th', { scope: 'col' }, '对象'),
                  h('th', { scope: 'col', style: { width: '120px' } }, '原因'),
                  h('th', { scope: 'col', style: { width: '170px' } }, '到期'),
                  h('th', { scope: 'col', style: { width: '80px' } }, '状态'),
                  h('th', { className: 'is-ops', scope: 'col' }, '操作')
                )
              ),
              h('tbody', null,
                state.rows.map((row) => h('tr', { key: row.id },
                  h('td', null, SCOPE_LABEL[row.scope] || row.scope),
                  h('td', row.scope === 'todo' ? null : { className: 'epcp-mono' }, row.targetLabel || row.scopeValue || row.keywords || '—'),
                  h('td', null, row.reason || '—'),
                  h('td', null, row.expiresAt ? fmtTime(row.expiresAt) : '永久'),
                  h('td', null, h(Badge, { tone: row.active ? 'warning' : 'neutral' }, row.active ? '生效中' : '已过期')),
                  h('td', { className: 'is-ops' },
                    h(Button, {
                      size: 'sm',
                      variant: 'ghost',
                      icon: 'restore',
                      loading: state.revoking === row.id,
                      busyText: '撤销中',
                      disabled: !row.active,
                      onClick: () => revoke(row)
                    }, '撤销')
                  )
                ))
              )
            )
          )
          : null
      );
    }

    function pickTemplateByQuestion(templates, question) {
      const text = String(question || '');
      let best = null;
      for (const template of templates || []) {
        let score = 0;
        for (const token of template.match || []) {
          if (token && text.indexOf(token) >= 0) score += 1;
        }
        if (score > 0 && (!best || score > best.score)) best = { template: template, score: score };
      }
      return best ? best.template : (templates || [])[0] || null;
    }

    function FollowupDialog(props) {
      const dialog = props.dialog;
      const caseData = props.caseData;
      const templates = (props.config && props.config.templates) || [];
      const preset = pickTemplateByQuestion(templates, dialog.question);
      const [templateId, setTemplateId] = useState(preset ? preset.id : '');
      const [state, setState] = useState({ pending: false, result: null, error: '' });
      const cancelRef = useRef(null);
      const template = templates.find((entry) => entry.id === templateId) || templates[0] || null;

      const run = async () => {
        setState({ pending: true, result: null, error: '' });
        const result = await caseData.followup({
          conversationId: dialog.conversationId,
          question: dialog.question,
          templateId: template ? template.id : undefined
        });
        setState({ pending: false, result: result, error: '' });
        if (result && result.ok) {
          props.notify({ tone: 'success', text: '追问已发送到「' + dialog.conversationTitle + '」' });
        }
      };

      const reasons = state.result && Array.isArray(state.result.reasons) ? state.result.reasons : [];

      return h(Modal, {
        title: '固定模板追问',
        description: '只有命中固定模板并通过安全检查时才会自动发送；否则会给出原因交回人工。',
        onClose: props.onClose,
        initialFocusRef: cancelRef,
        footer: [
          h(Button, { key: 'back', buttonRef: cancelRef, onClick: props.onClose, disabled: state.pending }, state.result && state.result.ok ? '关闭' : '返回编辑'),
          state.result && state.result.ok
            ? null
            : h(Button, {
              key: 'send',
              variant: 'primary',
              icon: 'send',
              loading: state.pending,
              busyText: '正在发送…',
              disabled: !template,
              onClick: run
            }, '确认发送追问')
        ]
      },
        h(DescriptionList, {
          items: [
            { label: '目标会话', value: dialog.conversationTitle || '未知会话' },
            { label: '为什么追问', value: excerpt(dialog.question || '（没有问题描述）', 120) }
          ]
        }),
        templates.length
          ? h('fieldset', { className: 'epcp-field', style: { border: 0, margin: 0, padding: 0 } },
            h('legend', { className: 'epcp-fieldLabel' }, '选择模板'),
            h('div', { className: 'epcp-list' },
              templates.map((entry) => h('label', {
                key: entry.id,
                className: 'epcp-check',
                style: { alignItems: 'flex-start', padding: '8px 10px', border: '1px solid ' + (entry.id === templateId ? 'var(--epcp-brand)' : 'var(--epcp-border)'), borderRadius: '6px' }
              },
                h('input', {
                  type: 'radio',
                  name: 'epcp-followup-template',
                  checked: entry.id === templateId,
                  onChange: () => setTemplateId(entry.id)
                }),
                h('span', null,
                  h('span', { className: 'epcp-strong' }, entry.name),
                  h('span', { className: 'epcp-meta', style: { display: 'block' } }, entry.text)
                )
              ))
            )
          )
          : h(InlineAlert, { tone: 'warning', title: '没有可用的固定模板' }, '请先在插件配置里确认 followupTemplates。'),
        template
          ? h('div', { className: 'epcp-section' },
            h('h3', { className: 'epcp-sectionTitle' }, '最终发送全文', h('span', { className: 'epcp-sectionSub' }, '末尾自动包含 AI 标注')),
            h('div', { className: 'epcp-quote', style: { maxHeight: '200px', overflow: 'auto' } }, composePreview(template.text))
          )
          : null,
        state.result && state.result.ok
          ? h(InlineAlert, { tone: 'success', title: '追问已发送' },
            'UID ' + (state.result.messageUId || '（客户端未回传）') + ' · ' + fmtTime(state.result.sentTime || Date.now()) + '。审计里可以回查。')
          : null,
        state.result && !state.result.ok
          ? h(InlineAlert, { tone: 'warning', title: '未自动发送' },
            h('div', null,
              h('p', { style: { margin: '0 0 6px' } }, '跳过原因（未发出任何消息）：'),
              h('ul', { style: { margin: 0, paddingLeft: '18px' } },
                (reasons.length ? reasons : ['不满足自动发送条件']).map((reason, index) => h('li', { key: index }, reason))
              )
            ))
          : null
      );
    }

    function SendPreviewDialog(props) {
      const snapshot = props.dialog.snapshot;
      const wb = props.wb;
      const [state, setState] = useState({ sending: false, error: '', code: '' });
      const backRef = useRef(null);
      const over = snapshot.mode === 'legacy' || Number(snapshot.length) > Number(snapshot.limit);

      const confirm = async (force) => {
        setState({ sending: true, error: '', code: '' });
        const result = await wb.send(force ? { forceLong: true, acceptStale: true } : {});
        if (result && result.ok) {
          props.onClose();
          return;
        }
        setState({
          sending: false,
          error: (result && result.error) || '发送失败，请稍后重试',
          code: (result && result.code) || ''
        });
      };

      const retryable = state.code === 'TOO_LONG' || state.code === 'STALE_TODO' || state.code === 'STALE_DRAFT';

      return h(Modal, {
        title: '发送前确认',
        description: '发送后会真实发出这条消息，请确认目标与最终全文。',
        onClose: state.sending ? () => {} : props.onClose,
        initialFocusRef: backRef,
        footer: [
          h(Button, { key: 'back', buttonRef: backRef, onClick: props.onClose, disabled: state.sending }, '返回编辑'),
          retryable
            ? h(Button, { key: 'force', variant: 'danger', loading: state.sending, busyText: '正在发送…', onClick: () => confirm(true) }, '仍然发送')
            : h(Button, {
              key: 'send',
              variant: 'primary',
              icon: 'send',
              loading: state.sending,
              busyText: '正在发送…',
              onClick: () => confirm(false)
            }, '确认发送到「' + (snapshot.conversationTitle || '该会话') + '」')
        ]
      },
        h(DescriptionList, {
          items: [
            { label: '目标会话', value: snapshot.conversationTitle || '未知会话' },
            { label: '消息渠道', value: 'EpointMsg / 本机客户端' },
            { label: '发送身份', value: '当前登录账号（人工确认）' },
            { label: '正文字数', value: String(snapshot.length || 0) + ' / ' + String(snapshot.limit || 200) + ' 字' }
          ]
        }),
        h(InlineAlert, { tone: 'info' },
          '正文末尾自动包含「—— 本消息由 AI 助手代发」；如果正文里已经有这句，不会再重复添加。'
          + (snapshot.dirty ? ' 当前有未保存修改，发送前会先保存同一正文。' : '')
        ),
        over
          ? h(InlineAlert, { tone: 'warning', title: '正文超过默认上限' },
            'IM 正文建议 80–160 字、硬上限 200 字；追问上限 80 字。超长会保留二次确认。')
          : null,
        snapshot.stale
          ? h(InlineAlert, { tone: 'warning', title: '事项已有新消息' }, '草稿基于较早的上下文，发送前请重新核对。')
          : null,
        snapshot.degraded
          ? h(InlineAlert, { tone: 'warning', title: '这条草稿是规则兜底生成' }, '请逐条核对最终正文与证据后再发送。')
          : null,
        h('div', { className: 'epcp-section' },
          h('h3', { className: 'epcp-sectionTitle' }, '最终发送全文', h('span', { className: 'epcp-sectionSub' }, '保留换行')),
          h('div', {
            className: 'epcp-quote',
            style: { maxHeight: '320px', overflow: 'auto' },
            'aria-label': '最终发送全文'
          }, composePreview(snapshot.text))
        ),
        state.error ? h(InlineAlert, { tone: 'error', title: '发送未完成' }, state.error) : null
      );
    }

    function LeaveDialog(props) {
      const cancelRef = useRef(null);
      return h(Modal, {
        title: '有未保存的内容',
        description: '关闭面板会丢失当前未保存的修改。',
        onClose: props.onClose,
        initialFocusRef: cancelRef,
        size: 'narrow',
        footer: [
          h(Button, { key: 'stay', buttonRef: cancelRef, onClick: props.onClose }, '继续编辑'),
          h(Button, { key: 'leave', variant: 'danger', onClick: props.onLeave }, '放弃修改并返回对话')
        ]
      },
        h(InlineAlert, { tone: 'warning', title: '尚未保存' },
          '草稿、任务条目或设置里的修改还在当前页面。先保存，或确认放弃后再关闭。'
        )
      );
    }

    function DialogHost(props) {
      const dialog = props.dialog;
      if (!dialog) return null;
      const close = props.onClose;
      if (dialog.type === 'dismiss') {
        return h(DismissDialog, { dialog: dialog, work: props.wb, onClose: close });
      }
      if (dialog.type === 'export') {
        return h(ExportDialog, { dialog: dialog, work: props.work, onClose: close });
      }
      if (dialog.type === 'suppressions') {
        return h(SuppressionsDialog, {
          notify: props.notify,
          refreshStatus: props.refreshStatus,
          onClose: close,
          onChanged: async () => {
            await props.wb.loadList(true);
            await props.wb.refreshCounts();
          }
        });
      }
      if (dialog.type === 'sendPreview') {
        return h(SendPreviewDialog, { dialog: dialog, wb: props.wb, onClose: close });
      }
      if (dialog.type === 'leave') {
        return h(LeaveDialog, { onClose: close, onLeave: props.onLeave });
      }
      return null;
    }

    // ======================================================================
    // 页面骨架：侧导航 / 顶栏 / 工作页
    // ======================================================================
    const NAV_ITEMS = [
      { key: 'work', label: '工作', icon: 'work', desc: '待办与消息' },
      { key: 'report', label: '任务清单', icon: 'report', desc: '我做过什么' },
      { key: 'audit', label: '审计', icon: 'audit', desc: '操作留痕' },
      { key: 'settings', label: '设置', icon: 'settings', desc: '配置与诊断' }
    ];

    function SideNav(props) {
      const status = props.status || {};
      const bridge = status.bridge || {};
      const connected = Boolean(bridge.ok);
      return h('nav', { className: 'epcp-sidenav', 'aria-label': '面板主导航' },
        NAV_ITEMS.map((item) => h('button', {
          key: item.key,
          type: 'button',
          className: 'epcp-navBtn',
          title: item.label + ' · ' + item.desc,
          'aria-current': props.nav === item.key ? 'page' : undefined,
          onClick: () => props.onNavigate(item.key)
        },
          h(Icon, { name: item.icon, size: 18 }),
          h('span', { className: 'epcp-navLabel' }, item.label),
          item.key === 'work' && props.todoBadge ? h('span', { className: 'epcp-navCount' }, props.todoBadge) : null
        )),
        h('div', { className: 'epcp-navFoot' },
          h('div', { className: 'epcp-navStatus' },
            h('span', { className: 'epcp-dot ' + (connected ? 'is-on' : 'is-off') }),
            h('span', { className: 'epcp-navText' }, connected ? '客户端已连接' : '客户端未连接')
          ),
          h('div', { className: 'epcp-navFootText' },
            status.lastSyncAt ? '最近同步 ' + relTime(status.lastSyncAt) : '尚未同步'
          )
        )
      );
    }

    function AppHeader(props) {
      const status = props.status || {};
      const bridge = status.bridge || {};
      const connected = Boolean(bridge.ok);
      return h('header', { className: 'epcp-header' },
        h('div', { className: 'epcp-headerText' },
          h('span', { className: 'epcp-headerTitle' }, '新点通讯'),
          h('span', { className: 'epcp-headerSub' }, props.moduleTitle)
        ),
        h('div', { className: 'epcp-headerActions' },
          h('span', {
            className: 'epcp-connState',
            title: connected ? '本机 EpointMsg 客户端可用' : (bridge.error || '客户端未连接，同步与发送不可用')
          },
            h('span', { className: 'epcp-dot ' + (connected ? 'is-on' : 'is-off') }),
            connected ? '已连接' : '未连接'
          ),
          h(Button, {
            icon: 'sync',
            size: 'sm',
            loading: props.syncing,
            busyText: '同步中…',
            onClick: props.onSync,
            title: '从本机客户端拉取最近消息'
          }, '同步'),
          h(Button, { icon: 'external', size: 'sm', onClick: props.onClose, title: '返回对话（Esc 也可）' }, '返回对话')
        )
      );
    }

    function WorkPage(props) {
      const app = props.app;
      const work = props.work;
      const wb = props.wb;
      const workView = props.workView;
      const setWorkView = props.setWorkView;
      const [visitedViews, setVisitedViews] = useState({ items: true });

      useEffect(() => {
        setVisitedViews((prev) => (prev[workView] ? prev : Object.assign({}, prev, { [workView]: true })));
      }, [workView]);

      const tabCount = (value) => {
        if (value === 'attention') return wb.attention.length;
        return Number((wb.counts || {})[value] || 0);
      };

      return h('div', { className: 'epcp-content' },
        h('div', { className: 'epcp-workBar' },
          h(Segmented, {
            label: '工作视图',
            value: workView,
            options: [
              { value: 'items', label: '事项', count: wb.counts.open || 0 },
              { value: 'messages', label: '消息', count: (work.cards || []).length }
            ],
            onChange: setWorkView
          }),
          workView === 'items'
            ? h(Segmented, {
              label: '事项状态',
              value: wb.tab,
              options: WORK_TABS.map((entry) => ({ value: entry.value, label: entry.label, count: tabCount(entry.value) })),
              onChange: wb.setTab
            })
            : null,
          h('span', { className: 'epcp-grow' }),
          h('span', { className: 'epcp-meta' }, workView === 'items'
            ? (wb.tab === 'attention'
              ? '免打扰群与普通群的弱信号只做摘要，不进主队列'
              : '选中事项后在右侧办理；方向键切换，Enter 选中，Ctrl+S 保存')
            : '选中会话查看时间线；需要办理时到「事项」里原位处理')
        ),
        h('div', { className: 'epcp-content' },
          h('div', { className: 'epcp-contentPane', style: workView === 'items' ? undefined : { display: 'none' } },
            visitedViews.items ? h(WorkItemBench, { app: app, wb: wb, visible: workView === 'items' }) : null
          ),
          h('div', { className: 'epcp-contentPane', style: workView === 'messages' ? undefined : { display: 'none' } },
            visitedViews.messages ? h(WorkMessages, { app: app, data: work, visible: workView === 'messages' }) : null
          )
        )
      );
    }

    // ======================================================================
    // 面板控制器
    // ======================================================================
    function Panel() {
      const pageRef = useRef(null);
      const width = useElementWidth(pageRef);
      const wClass = widthClass(width);
      useThemeGuard(pageRef);

      const [nav, setNav] = useState('work');
      const [workView, setWorkView] = useState('items');
      const [status, setStatus] = useState(null);
      const [config, setConfig] = useState(null);
      const [dialog, setDialog] = useState(null);
      const [toast, setToast] = useState(null);
      const [syncing, setSyncing] = useState(false);
      const [visited, setVisited] = useState({ work: true });

      const dialogRef = useLatestRef(dialog);

      const notify = useCallback((next) => {
        setToast(Object.assign({ tone: 'info' }, next, { id: Date.now() + Math.random() }));
      }, []);

      const refreshStatus = useCallback(async () => {
        try {
          const data = await call('status');
          setStatus(data);
        } catch (error) {
          setStatus((prev) => prev || { bridge: { ok: false, error: errorText(error) } });
        }
      }, []);

      /** 重新拉取配置：设置页保存后刷新表单与只读诊断。 */
      const refreshConfig = useCallback(async () => {
        try {
          const data = await call('getSettings');
          setConfig(data);
          return data;
        } catch (error) {
          notify({ tone: 'error', text: '配置刷新失败：' + errorText(error) });
          return null;
        }
      }, [notify]);

      // 可变的 app 上下文：子组件通过它调用面板动作；每次渲染刷新字段
      const appRef = useRef(null);
      if (!appRef.current) appRef.current = {};
      const app = appRef.current;
      app.projects = (config && config.projects) || [];
      app.config = config;
      app.status = status;
      app.widthClass = wClass;
      app.notify = notify;
      app.refreshStatus = refreshStatus;
      app.refreshConfig = refreshConfig;
      app.openDialog = (next) => setDialog(next);
      app.closeDialog = () => setDialog(null);
      app.setDirty = () => {};

      const showItems = nav === 'work' && workView === 'items';
      const work = useWorkData({ app: app, activeView: nav === 'work' && workView === 'messages' ? 'messages' : null });
      const wb = useWorkbench({ app: app, active: showItems });
      app.dataRefreshKey = work.refreshKey;
      app.bumpRefresh = work.bumpRefresh;
      app.showConversation = (conversationId) => {
        setNav('work');
        setWorkView('messages');
        work.setSelectedConversationId(conversationId);
      };

      /** 发送前预览：一次人工确认，不再弹重复全文。 */
      app.openSendPreview = () => {
        const draft = wb.detail.draft;
        if (!draft) {
          notify({ tone: 'warning', text: '还没有草稿，先点「办理并生成回复」或「人工起草」' });
          return;
        }
        const text = String(wb.reply.text || '').trim();
        if (!text) {
          notify({ tone: 'warning', text: '正文还是空的，先写一句能直接发出去的话' });
          return;
        }
        setDialog({
          type: 'sendPreview',
          snapshot: {
            draftId: draft.id,
            text: text,
            conversationTitle: wb.detail.todo ? wb.detail.todo.conversationTitle : '',
            dirty: wb.reply.dirty,
            mode: draft.mode,
            limit: wb.limit,
            length: text.length,
            stale: wb.reply.stale,
            degraded: Boolean(draft.aiMeta && draft.aiMeta.degraded)
          }
        });
      };

      const dirtyCheck = () => Boolean(wb.reply.dirty);
      const dirtyCheckRef = useLatestRef(dirtyCheck);
      const showItemsRef = useLatestRef(showItems);
      const openPreviewRef = useLatestRef(app.openSendPreview);

      const requestClose = useCallback(() => {
        if (dirtyCheckRef.current()) setDialog({ type: 'leave' });
        else closePanel();
      }, []);

      const syncNow = async () => {
        setSyncing(true);
        try {
          const result = await call('sync', { force: true });
          notify({
            tone: result && result.skipped ? 'warning' : 'success',
            text: result && result.skipped
              ? '已有一轮同步在进行'
              : '同步完成，新增 ' + Number((result && result.added) || 0) + ' 条消息'
          });
          await refreshStatus();
          work.bumpRefresh();
          if (showItems) await wb.loadList(true);
        } catch (error) {
          notify({ tone: 'error', text: '同步失败：' + errorText(error) });
        } finally {
          setSyncing(false);
        }
      };

      useEffect(() => {
        let alive = true;
        call('getSettings')
          .then((data) => {
            if (alive) setConfig(data);
          })
          .catch((error) => {
            if (alive) notify({ tone: 'error', text: '配置加载失败：' + errorText(error) });
          });
        refreshStatus();
        const timer = setInterval(refreshStatus, 20000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [refreshStatus, notify]);

      useEffect(() => {
        setVisited((prev) => (prev[nav] ? prev : Object.assign({}, prev, { [nav]: true })));
      }, [nav]);

      useEffect(() => {
        if (!toast) return undefined;
        const timer = setTimeout(() => setToast(null), toast.tone === 'error' ? 10000 : 6000);
        return () => clearTimeout(timer);
      }, [toast]);

      // Esc 只关最上层浮层；Ctrl/Cmd+Enter 打开发送预览（目标与全文仍会显示）
      useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (dialogRef.current) return;
            if (dirtyCheckRef.current()) {
              setDialog({ type: 'leave' });
              return;
            }
            closePanel();
            return;
          }
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            if (dialogRef.current || !showItemsRef.current()) return;
            event.preventDefault();
            if (openPreviewRef.current) openPreviewRef.current();
          }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, []);

      // 页面刷新/关闭时提示未保存内容
      useEffect(() => {
        const beforeUnload = (event) => {
          if (!dirtyCheckRef.current()) return;
          event.preventDefault();
          event.returnValue = '';
          return '';
        };
        window.addEventListener('beforeunload', beforeUnload);
        return () => window.removeEventListener('beforeunload', beforeUnload);
      }, []);

      const leaveNow = () => {
        setDialog(null);
        closePanel();
      };

      const todoBadge = Number((wb.counts || {}).open || 0);
      const moduleTitles = {
        work: workView === 'items' ? '工作 · 事项办理' : '工作 · 消息',
        report: '任务清单 · 工时材料',
        audit: '审计 · 操作留痕',
        settings: '设置 · 配置与诊断'
      };

      return h('div', { className: 'epcp-page ' + wClass, ref: pageRef },
        h('style', null, CSS),
        h('div', { className: 'epcp-shell' },
          h(SideNav, {
            nav: nav,
            status: status,
            todoBadge: todoBadge,
            onNavigate: (key) => setNav(key)
          }),
          h('div', { className: 'epcp-main' },
            h(AppHeader, {
              status: status,
              syncing: syncing,
              moduleTitle: moduleTitles[nav] || '',
              onSync: syncNow,
              onClose: requestClose
            }),
            h('div', { className: 'epcp-content' },
              h('div', { className: 'epcp-contentPane', style: nav === 'work' ? undefined : { display: 'none' } },
                visited.work
                  ? h(WorkPage, {
                    app: app,
                    work: work,
                    wb: wb,
                    workView: workView,
                    setWorkView: setWorkView
                  })
                  : null
              ),
              h('div', { className: 'epcp-contentPane', style: nav === 'report' ? undefined : { display: 'none' } },
                visited.report ? h(ReportPage, { app: app }) : null
              ),
              h('div', { className: 'epcp-contentPane', style: nav === 'audit' ? undefined : { display: 'none' } },
                visited.audit ? h(AuditPage, null) : null
              ),
              h('div', { className: 'epcp-contentPane', style: nav === 'settings' ? undefined : { display: 'none' } },
                visited.settings ? h(SettingsPage, { app: app }) : null
              )
            )
          )
        ),
        h(DialogHost, {
          dialog: dialog,
          work: work,
          wb: wb,
          config: config,
          notify: notify,
          refreshStatus: refreshStatus,
          onClose: () => setDialog(null),
          onLeave: leaveNow
        }),
        h(Toast, { toast: toast, onDismiss: () => setToast(null) })
      );
    }

    // ======================================================================
    // 入口：左侧栏全局面板行
    // ======================================================================

    function ChatGlyph(props) {
      return h('svg', {
        className: props.className,
        style: props.style,
        viewBox: '0 0 36 36',
        'aria-hidden': 'true',
        focusable: 'false'
      },
        h('path', {
          d: 'M9.5 7.5h17a3.5 3.5 0 0 1 3.5 3.5v10a3.5 3.5 0 0 1-3.5 3.5H15l-5 4.2v-4.2h-.5A3.5 3.5 0 0 1 6 21V11a3.5 3.5 0 0 1 3.5-3.5Z',
          fill: 'currentColor',
          opacity: 0.9
        }),
        h('path', {
          d: 'M11.5 13.2h13',
          stroke: 'var(--dsw-alias-bg-base)',
          strokeWidth: 1.8,
          strokeLinecap: 'round'
        })
      );
    }

    /** 左侧栏全局面板行的图标：行按钮、标签、选中态与固定操作由外壳托管。 */
    function PanelIcon({ size = 16 }) {
      return h(ChatGlyph, { style: { width: size, height: size, display: 'block' } });
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        resolveLayout(ctx);
        // 主面板：点入口后整页显示（不替换 DSH 侧栏与主题）
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel)
        );
        // 左侧栏全局面板行：点击由外壳选中 main 面板（PANEL_ID），
        // 行的按钮、标签、选中态与固定/取消固定都由 DSH 侧边栏托管。
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 5, label: () => '通讯面板' },
            PanelIcon
          )
        );
      }
    };
  }
});
