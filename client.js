/**
 * 新点即时通讯智能面板 · 浏览器端。
 *
 * 由左侧栏底部的「通讯」图标打开全屏面板；所有数据通过同源
 * POST /epoint-chat-panel/api 从 Host 取得，浏览器端不直接连 MCP。
 */
window.__ModuleLoader__.load({
  id: '@local/epoint-chat-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;

    const API = '/epoint-chat-panel/api';

    // ---------- 主面板导航 ----------
    // 面板注册到 main 槽位（key = PANEL_ID），通过 layout.selectPanel 切换，
    // 不再以浮层形式盖在当前界面上。
    const PANEL_ID = 'epoint-chat-panel';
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
    function openPanel() {
      resolveLayout();
      try {
        if (layoutRef && typeof layoutRef.selectPanel === 'function') layoutRef.selectPanel(PANEL_ID);
      } catch (error) {
        console.error('[epoint-chat-panel] 打开面板失败', error);
      }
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
      const payload = await response.json().catch(() => ({ ok: false, error: `响应不是 JSON（HTTP ${response.status}）` }));
      if (!payload || payload.ok !== true) throw new Error((payload && payload.error) || '请求失败');
      return payload.data;
    }

    /** 带序号防竞态：只接受最后一次发起的结果。 */
    function createLatestGuard() {
      let seq = 0;
      return () => {
        seq += 1;
        const mine = seq;
        return () => mine === seq;
      };
    }

    // ---------- 小工具 ----------
    const pad = (n) => String(n).padStart(2, '0');
    function fmtTime(value) {
      const num = Number(value);
      if (!num) return '—';
      const date = new Date(num);
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    function fmtDay(value) {
      const num = Number(value);
      if (!num) return '';
      const date = new Date(num);
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }
    function today(offsetDays) {
      const date = new Date();
      date.setDate(date.getDate() + (offsetDays || 0));
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    }

    const styles = `
.epcp-entry{display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;font-family:inherit}
.epcp-entry:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.epcp-entry-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary)}
.epcp-glyph{width:16px;height:16px;display:block}
.epcp-page{height:100%;width:100%;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);font-size:13px;overflow:hidden}
.epcp-pageInner{height:100%;min-height:0;display:flex;flex-direction:column}
.epcp-nav{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px;font-family:inherit}
.epcp-nav:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.epcp-menuRow{display:flex;align-items:center;gap:8px;width:100%;height:32px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;font-size:13px;font-family:inherit;text-align:left}
.epcp-menuRow:hover{background:var(--dsw-alias-bg-layer-2)}
.epcp-menuIcon{width:16px;height:16px;flex:0 0 auto;opacity:.85}
.epcp-head{display:flex;align-items:center;gap:10px;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:0 0 auto}
.epcp-title{font-size:15px;font-weight:600;margin:0}
.epcp-sub{color:var(--dsw-alias-label-tertiary);font-size:12px}
.epcp-spacer{flex:1}
.epcp-btn{height:28px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;font-family:inherit}
.epcp-btn:hover{background:var(--dsw-alias-bg-layer-2)}
.epcp-btn:disabled{opacity:.45;cursor:not-allowed}
.epcp-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff}
.epcp-btn-danger{color:var(--dsw-alias-state-error-primary)}
.epcp-tabs{display:flex;gap:4px;padding:8px 14px 0;border-bottom:1px solid var(--dsw-alias-border-l1);flex:0 0 auto}
.epcp-tab{height:32px;padding:0 12px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:13px;border-bottom:2px solid transparent;font-family:inherit}
.epcp-tab[data-active="true"]{color:var(--dsw-alias-brand-primary);border-bottom-color:var(--dsw-alias-brand-primary)}
.epcp-body{flex:1;overflow:auto;padding:14px 18px 24px}
.epcp-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.epcp-input,.epcp-select{height:28px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit}
.epcp-input-wide{min-width:200px}
.epcp-card{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px 12px;margin-bottom:8px;background:var(--dsw-alias-bg-layer-2)}
.epcp-card-head{display:flex;align-items:center;gap:8px;margin-bottom:4px}
.epcp-card-title{font-weight:600;font-size:13px}
.epcp-meta{color:var(--dsw-alias-label-tertiary);font-size:11px}
.epcp-preview{color:var(--dsw-alias-label-secondary);font-size:12px;margin-top:4px;line-height:1.5;word-break:break-all}
.epcp-tags{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
.epcp-tag{font-size:11px;padding:1px 6px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.epcp-tag-high{background:var(--dsw-alias-state-error-primary);color:#fff}
.epcp-tag-warn{background:var(--dsw-alias-state-warn-primary);color:#fff}
.epcp-tag-ok{background:var(--dsw-alias-state-success-primary);color:#fff}
.epcp-empty{color:var(--dsw-alias-label-tertiary);font-size:12px;padding:24px 0;text-align:center}
.epcp-error{color:var(--dsw-alias-state-error-primary);font-size:12px;margin:8px 0}
.epcp-status{display:flex;gap:16px;align-items:center;padding:8px 18px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary);font-size:11px;flex:0 0 auto;flex-wrap:wrap}
.epcp-dot{width:7px;height:7px;border-radius:50%;display:inline-block;margin-right:4px}
.epcp-dot-on{background:var(--dsw-alias-state-success-primary)}
.epcp-dot-off{background:var(--dsw-alias-state-error-primary)}
.epcp-dot-idle{background:var(--dsw-alias-state-idle-primary)}
.epcp-drawer{position:absolute;inset:0;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base));display:flex;flex-direction:column;z-index:2}
.epcp-msg{display:flex;gap:8px;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l1)}
.epcp-msg-me{flex-direction:row-reverse}
.epcp-msg-who{width:64px;flex:0 0 auto;color:var(--dsw-alias-label-tertiary);font-size:11px;text-align:right}
.epcp-msg-text{flex:1;line-height:1.6;word-break:break-word;white-space:pre-wrap}
.epcp-day{margin:14px 0 6px;font-weight:600;font-size:13px;display:flex;align-items:center;gap:8px}
.epcp-item{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;margin-bottom:6px}
.epcp-textarea{width:100%;min-height:180px;padding:8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;line-height:1.6;font-family:inherit;resize:vertical;box-sizing:border-box}
.epcp-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px}
.epcp-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.epcp-note{background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:8px 10px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6}
`;

    // ---------- 通用控件 ----------
    function Btn(props) {
      const cls = ['epcp-btn'];
      if (props.variant === 'primary') cls.push('epcp-btn-primary');
      if (props.variant === 'danger') cls.push('epcp-btn-danger');
      return h('button', { type: 'button', className: cls.join(' '), disabled: props.disabled, onClick: props.onClick, title: props.title }, props.children);
    }

    function Field(props) {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, props.label ? h('span', { className: 'epcp-meta' }, props.label) : null, props.children);
    }

    function Empty(props) {
      return h('div', { className: 'epcp-empty' }, props.children || '暂无数据');
    }

    function useAsync(fn, deps) {
      const [state, setState] = useState({ loading: false, error: '', data: null });
      const run = useCallback(async (...args) => {
        setState((prev) => ({ ...prev, loading: true, error: '' }));
        try {
          const data = await fn(...args);
          setState({ loading: false, error: '', data });
          return data;
        } catch (error) {
          setState({ loading: false, error: error instanceof Error ? error.message : String(error), data: null });
          return null;
        }
      }, deps || []);
      return [state, run];
    }

    // ---------- 消息整理 ----------
    const RANGE_PRESETS = [
      { key: 'today', label: '今天', days: 0 },
      { key: '3d', label: '近 3 天', days: 2 },
      { key: '7d', label: '近 7 天', days: 6 }
    ];

    function DigestTab(props) {
      const [preset, setPreset] = useState('7d');
      const [from, setFrom] = useState(today(-6));
      const [to, setTo] = useState(today(0));
      const [keyword, setKeyword] = useState('');
      const [type, setType] = useState('all');
      const [project, setProject] = useState('all');
      const [onlyMine, setOnlyMine] = useState(false);
      const [unreadOnly, setUnreadOnly] = useState(false);
      const [summaries, setSummaries] = useState({});
      const [notice, setNotice] = useState('');
      const [cards, setCards] = useState([]);
      const [openConv, setOpenConv] = useState(null);
      const [messages, setMessages] = useState([]);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const guardRef = useRef(null);
      if (!guardRef.current) guardRef.current = createLatestGuard();
      const projects = (props.config && props.config.projects) || [];

      const rangeMs = useCallback(() => ({
        from: new Date(`${from}T00:00:00`).getTime(),
        to: new Date(`${to}T23:59:59`).getTime()
      }), [from, to]);

      const load = useCallback(async () => {
        const accept = guardRef.current();
        setBusy(true);
        setError('');
        try {
          const { from: start, to: end } = rangeMs();
          const data = await call('listConversations', {
            from: start,
            to: end,
            type: type === 'all' ? undefined : Number(type),
            project: project === 'all' ? undefined : project,
            keyword: keyword.trim() || undefined,
            onlyMine,
            unreadOnly
          });
          if (!accept()) return;
          setCards(data || []);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }, [rangeMs, type, project, keyword, onlyMine, unreadOnly]);

      useEffect(() => {
        const timer = setTimeout(() => { load(); }, keyword ? 400 : 0);
        return () => clearTimeout(timer);
      }, [load]);

      const applyPreset = (key) => {
        setPreset(key);
        const item = RANGE_PRESETS.find((entry) => entry.key === key);
        if (item) {
          setFrom(today(-item.days));
          setTo(today(0));
        }
      };

      const openTimeline = async (card) => {
        setOpenConv(card);
        setMessages([]);
        try {
          const { from: start, to: end } = rangeMs();
          const list = await call('listMessages', { conversationId: card.conversationId, from: start, to: end, limit: 500 });
          setMessages(list || []);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      const exportAs = async (format) => {
        try {
          const { from: start, to: end } = rangeMs();
          const result = await call('exportMessages', { from: start, to: end, keyword: keyword.trim() || undefined, format });
          if (!result) return;
          if (result.kind === 'file') {
            setNotice(`已导出到 ${result.path}`);
          } else if (result.kind === 'markdown') {
            download(`聊天整理_${from}_${to}.md`, result.data, 'text/markdown');
          } else {
            download(`聊天整理_${from}_${to}.json`, JSON.stringify(result.data, null, 2), 'application/json');
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      const makeSummaries = async () => {
        setBusy(true);
        setError('');
        try {
          const list = await call('summarizeConversations', {
            cards: cards.slice(0, 20).map((card) => ({ conversationId: card.conversationId, title: card.title, messageCount: card.messageCount })),
            limit: 20
          });
          const map = {};
          for (const item of list || []) map[item.conversationId] = item.summary;
          setSummaries(map);
          setNotice(`已为 ${Object.keys(map).length} 个会话生成摘要`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      };

      const generateReport = async () => {
        setBusy(true);
        setError('');
        try {
          const result = await call('generateReport', { from, to, perDay: (props.config && props.config.config && props.config.config.perDayTasks) || undefined, includeWeekend: false });
          props.onReportGenerated(result);
          props.onTab('report');
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      };

      return h('div', null,
        h('div', { className: 'epcp-toolbar' },
          RANGE_PRESETS.map((item) => h(Btn, { key: item.key, variant: preset === item.key ? 'primary' : undefined, onClick: () => applyPreset(item.key) }, item.label)),
          h(Field, { label: '自定' },
            h('input', { className: 'epcp-input', type: 'date', value: from, onChange: (e) => { setPreset('custom'); setFrom(e.target.value); } }),
            h('span', { className: 'epcp-meta' }, '至'),
            h('input', { className: 'epcp-input', type: 'date', value: to, onChange: (e) => { setPreset('custom'); setTo(e.target.value); } })
          )
        ),
        h('div', { className: 'epcp-toolbar' },
          h('input', { className: 'epcp-input epcp-input-wide', placeholder: '搜索关键词', value: keyword, onChange: (e) => setKeyword(e.target.value) }),
          h('select', { className: 'epcp-select', value: type, onChange: (e) => setType(e.target.value) },
            h('option', { value: 'all' }, '全部会话'),
            h('option', { value: '1' }, '私聊'),
            h('option', { value: '3' }, '群聊')
          ),
          h('select', { className: 'epcp-select', value: project, onChange: (e) => setProject(e.target.value) },
            h('option', { value: 'all' }, '全部项目'),
            projects.map((item) => h('option', { key: item.id, value: item.id }, item.name))
          ),
          h('label', { className: 'epcp-meta', style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
            h('input', { type: 'checkbox', checked: onlyMine, onChange: (e) => setOnlyMine(e.target.checked) }),
            '仅看我参与'
          ),
          h('label', { className: 'epcp-meta', style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
            h('input', { type: 'checkbox', checked: unreadOnly, onChange: (e) => setUnreadOnly(e.target.checked) }),
            '仅未读'
          ),
          h('span', { className: 'epcp-spacer' }),
          h(Btn, { onClick: load, disabled: busy }, busy ? '加载中…' : '刷新'),
          h(Btn, { onClick: () => exportAs('markdown') }, '导出 MD'),
          h(Btn, { onClick: () => exportAs('json') }, '导出 JSON'),
          h(Btn, { onClick: () => exportAs('excel') }, '导出 Excel'),
          h(Btn, { onClick: makeSummaries, disabled: busy || !cards.length }, '生成摘要'),
          h(Btn, { variant: 'primary', onClick: generateReport, disabled: busy }, '生成任务')
        ),
        error ? h('div', { className: 'epcp-error' }, error) : null,
        notice ? h('div', { className: 'epcp-note', style: { marginBottom: '8px' } }, notice) : null,
        !cards.length && !busy ? h(Empty, null, '该区间内没有消息，先点状态栏的「立即同步」') : null,
        cards.map((card) => h('div', { key: card.conversationId, className: 'epcp-card' },
          h('div', { className: 'epcp-card-head' },
            h('span', { className: 'epcp-card-title' }, card.title || card.targetId),
            h('span', { className: 'epcp-meta' }, card.conversationType === 3 ? '群聊' : '私聊'),
            card.unread ? h('span', { className: 'epcp-tag epcp-tag-high' }, `未读 ${card.unread}`) : null,
            h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
            h('span', { className: 'epcp-meta' }, `${card.messageCount} 条 · ${fmtTime(card.lastTime)}`),
            h(Btn, { onClick: () => openTimeline(card) }, '查看'),
            h(Btn, { onClick: () => props.onCreateCase(card) }, '去办理')
          ),
          summaries[card.conversationId] ? h('div', { className: 'epcp-preview', style: { color: 'var(--dsw-alias-brand-primary)' } }, summaries[card.conversationId]) : null,
          h('div', { className: 'epcp-preview' }, card.preview),
          h('div', { className: 'epcp-tags' },
            (card.participants || []).map((name) => h('span', { key: name, className: 'epcp-tag' }, name)),
            (card.keywords || []).map((word) => h('span', { key: word, className: 'epcp-tag epcp-tag-warn' }, word)),
            card.projectId ? h('span', { className: 'epcp-tag epcp-tag-ok' }, projectName(projects, card.projectId)) : null
          )
        )),
        openConv ? h('div', { className: 'epcp-drawer' },
          h('div', { className: 'epcp-head' },
            h('h3', { className: 'epcp-title' }, openConv.title),
            h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
            h(Btn, { onClick: () => setOpenConv(null) }, '关闭')
          ),
          h('div', { className: 'epcp-body' },
            messages.length
              ? messages.map((message) => h('div', { key: message.uid, className: `epcp-msg ${Number(message.direction) === 1 ? 'epcp-msg-me' : ''}` },
                  h('div', { className: 'epcp-msg-who' }, message.from),
                  h('div', { className: 'epcp-msg-text' },
                    h('div', null, message.text),
                    h('div', { className: 'epcp-meta' }, message.readable)
                  )
                ))
              : h(Empty)
          )
        ) : null
      );
    }

    function projectName(projects, id) {
      const found = (projects || []).find((item) => item.id === id);
      return found ? found.name : id;
    }

    function download(filename, content, mime) {
      try {
        const blob = new Blob([content], { type: `${mime};charset=utf-8` });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      } catch {
        /* 浏览器阻止下载时静默失败，Host 侧导出仍可用 */
      }
    }

    // ---------- 待办 ----------
    function TodosTab(props) {
      const [status, setStatus] = useState('open');
      const [priority, setPriority] = useState('all');
      const [items, setItems] = useState([]);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const [suppressions, setSuppressions] = useState([]);
      const [showSupp, setShowSupp] = useState(false);
      const [dismissDays, setDismissDays] = useState('7');
      const [dismissReason, setDismissReason] = useState('已处理');
      const guardRef = useRef(null);
      if (!guardRef.current) guardRef.current = createLatestGuard();

      const load = useCallback(async () => {
        const accept = guardRef.current();
        setBusy(true);
        try {
          const data = await call('listTodos', { status, priority });
          if (!accept()) return;
          setItems(data || []);
          setError('');
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }, [status, priority]);

      useEffect(() => { load(); }, [load]);

      const scan = async () => {
        setBusy(true);
        try {
          await call('scanTodos', { force: true });
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      };

      const dismiss = async (todo) => {
        try {
          const days = Number(dismissDays);
          await call('dismissTodo', {
            todoId: todo.id,
            scope: 'conversation',
            days,
            reason: dismissReason
          });
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      const restore = async (todo) => {
        try {
          await call('restoreTodo', { todoId: todo.id });
          await load();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      const loadSuppressions = async () => {
        try {
          setSuppressions(await call('listSuppressions'));
          setShowSupp(true);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      return h('div', null,
        h('div', { className: 'epcp-toolbar' },
          h('select', { className: 'epcp-select', value: status, onChange: (e) => setStatus(e.target.value) },
            h('option', { value: 'open' }, '未完成'),
            h('option', { value: 'new' }, '新待办'),
            h('option', { value: 'in_progress' }, '办理中'),
            h('option', { value: 'dismissed' }, '已忽略'),
            h('option', { value: 'all' }, '全部')
          ),
          h('select', { className: 'epcp-select', value: priority, onChange: (e) => setPriority(e.target.value) },
            h('option', { value: 'all' }, '全部优先级'),
            h('option', { value: 'high' }, '高'),
            h('option', { value: 'normal' }, '普通'),
            h('option', { value: 'low' }, '低')
          ),
          h(Field, { label: '忽略' },
            h('select', { className: 'epcp-select', value: dismissDays, onChange: (e) => setDismissDays(e.target.value) },
              h('option', { value: '1' }, '24 小时'),
              h('option', { value: '7' }, '7 天'),
              h('option', { value: '0' }, '永久')
            ),
            h('select', { className: 'epcp-select', value: dismissReason, onChange: (e) => setDismissReason(e.target.value) },
              ['已处理', '不相关', '已在别处跟进', '误判', '暂不处理'].map((item) => h('option', { key: item, value: item }, item))
            )
          ),
          h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
          h(Btn, { onClick: load, disabled: busy }, '刷新'),
          h(Btn, { onClick: scan, disabled: busy, variant: 'primary' }, busy ? '扫描中…' : '扫描待办'),
          h(Btn, { onClick: loadSuppressions }, '忽略管理')
        ),
        error ? h('div', { className: 'epcp-error' }, error) : null,
        showSupp
          ? h('div', { className: 'epcp-card' },
              h('div', { className: 'epcp-card-head' },
                h('span', { className: 'epcp-card-title' }, '忽略规则'),
                h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
                h(Btn, { onClick: () => setShowSupp(false) }, '关闭')
              ),
              suppressions.length
                ? suppressions.map((item) => h('div', { key: item.id, className: 'epcp-item' },
                    h('div', null, `${scopeLabel(item.scope)}：${item.scopeValue || item.keywords || ''}`),
                    h('div', { className: 'epcp-meta' }, `${item.reason || ''} · ${item.expiresAt ? `到期 ${fmtTime(item.expiresAt)}` : '永久'} · ${item.active ? '生效中' : '已过期'}`),
                    h(Btn, { onClick: async () => { await call('deleteSuppression', { id: item.id }); await loadSuppressions(); } }, '撤销')
                  ))
                : h(Empty, null, '没有忽略规则')
            )
          : null,
        !items.length && !busy ? h(Empty, null, '没有待办，点「扫描待办」生成') : null,
        items.map((todo) => h('div', { key: todo.id, className: 'epcp-card' },
          h('div', { className: 'epcp-card-head' },
            h('span', { className: 'epcp-card-title' }, todo.title),
            todo.priority === 'high' ? h('span', { className: 'epcp-tag epcp-tag-high' }, '高') : null,
            h('span', { className: 'epcp-tag' }, todo.category || 'other'),
            todo.project ? h('span', { className: 'epcp-tag epcp-tag-ok' }, projectName((props.config && props.config.projects) || [], todo.project)) : null,
            h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
            h('span', { className: 'epcp-meta' }, `${todo.conversationTitle || todo.conversationId} · ${fmtTime(todo.createdAt)}`)
          ),
          h('div', { className: 'epcp-preview' }, todo.summary),
          todo.ask ? h('div', { className: 'epcp-meta' }, `建议追问：${todo.ask}`) : null,
          h('div', { className: 'epcp-toolbar', style: { marginTop: '8px', marginBottom: 0 } },
            h(Btn, { variant: 'primary', onClick: () => props.onCreateCaseFromTodo(todo) }, '去办理'),
            h(Btn, { onClick: () => dismiss(todo) }, '忽略'),
            h(Btn, { onClick: () => restore(todo) }, '恢复'),
            h('span', { className: 'epcp-meta' }, `置信度 ${(Number(todo.confidence || 0) * 100).toFixed(0)}%`)
          )
        ))
      );
    }

    function scopeLabel(scope) {
      return { todo: '单条待办', conversation: '整个会话', topic: '关键词', sender: '发送人' }[scope] || scope;
    }

    // ---------- 任务清单 ----------
    function ReportTab(props) {
      const [report, setReport] = useState(props.report || null);
      const [from, setFrom] = useState(today(-6));
      const [to, setTo] = useState(today(0));
      const [perDay, setPerDay] = useState((props.config && props.config.config && props.config.config.perDayTasks) || 5);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [editing, setEditing] = useState(null);
      const [draft, setDraft] = useState({ title: '', content: '' });

      useEffect(() => {
        if (props.report) setReport(props.report);
      }, [props.report]);

      useEffect(() => {
        if (report) return;
        call('latestReport').then((data) => { if (data) setReport(data); }).catch(() => {});
      }, []);

      const generate = async () => {
        setBusy(true);
        setError('');
        try {
          setReport(await call('generateReport', { from, to, perDay: Number(perDay), includeWeekend: false }));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      };

      const regenerateDay = async (day) => {
        if (!report) return;
        setBusy(true);
        try {
          setReport(await call('regenerateReportDay', { reportId: report.id, day }));
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      };

      const saveEdit = async () => {
        if (!editing) return;
        try {
          setReport(await call('updateReportItem', { itemId: editing.id, patch: draft }));
          setEditing(null);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      const exportAs = async (format) => {
        if (!report) return;
        try {
          const result = await call('exportReport', { reportId: report.id, format });
          setError('');
          alert(`已导出到：${result.path}`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      const days = report && report.days ? Object.keys(report.days).sort() : [];

      return h('div', null,
        h('div', { className: 'epcp-toolbar' },
          h(Field, { label: '区间' },
            h('input', { className: 'epcp-input', type: 'date', value: from, onChange: (e) => setFrom(e.target.value) }),
            h('span', { className: 'epcp-meta' }, '至'),
            h('input', { className: 'epcp-input', type: 'date', value: to, onChange: (e) => setTo(e.target.value) })
          ),
          h(Field, { label: '每天条数' },
            h('select', { className: 'epcp-select', value: perDay, onChange: (e) => setPerDay(e.target.value) },
              [4, 5, 6].map((n) => h('option', { key: n, value: n }, `${n} 条`))
            )
          ),
          h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
          h(Btn, { variant: 'primary', onClick: generate, disabled: busy }, busy ? '生成中…' : '生成任务清单'),
          report ? h(Btn, { onClick: () => exportAs('excel') }, '导出 Excel') : null,
          report ? h(Btn, { onClick: () => exportAs('markdown') }, '导出 MD') : null,
          report ? h(Btn, { onClick: () => exportAs('json') }, '导出 JSON') : null
        ),
        error ? h('div', { className: 'epcp-error' }, error) : null,
        report
          ? h('div', { className: 'epcp-note' }, `当前清单：${report.fromDate} ~ ${report.toDate}（第 ${report.version} 版，${(report.items || []).length} 条）`)
          : h(Empty, null, '还没有任务清单，选择区间后点「生成任务清单」'),
        days.map((day) => h('div', { key: day },
          h('div', { className: 'epcp-day' },
            h('span', null, day),
            h('span', { className: 'epcp-meta' }, `${report.days[day].length} 条`),
            h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
            h(Btn, { onClick: () => regenerateDay(day), disabled: busy }, '重生成这天')
          ),
          report.days[day].map((item) => h('div', { key: item.id, className: 'epcp-item' },
            editing && editing.id === item.id
              ? h('div', null,
                  h('input', { className: 'epcp-input', style: { width: '100%', marginBottom: '6px' }, value: draft.title, onChange: (e) => setDraft({ ...draft, title: e.target.value }) }),
                  h('textarea', { className: 'epcp-textarea', style: { minHeight: '90px' }, value: draft.content, onChange: (e) => setDraft({ ...draft, content: e.target.value }) }),
                  h('div', { className: 'epcp-toolbar', style: { marginTop: '6px', marginBottom: 0 } },
                    h(Btn, { variant: 'primary', onClick: saveEdit }, '保存'),
                    h(Btn, { onClick: () => setEditing(null) }, '取消')
                  )
                )
              : h('div', null,
                  h('div', { className: 'epcp-card-head' },
                    h('span', { className: 'epcp-mono' }, String(item.seq).padStart(2, '0')),
                    h('span', { className: 'epcp-card-title' }, item.title),
                    item.overtime ? h('span', { className: 'epcp-tag epcp-tag-warn' }, '加班') : null,
                    item.edited ? h('span', { className: 'epcp-tag' }, '已编辑') : null,
                    h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
                    h(Btn, { onClick: () => { setEditing(item); setDraft({ title: item.title, content: item.content }); } }, '编辑')
                  ),
                  h('div', { className: 'epcp-preview' }, item.content)
                )
          ))
        ))
      );
    }

    // ---------- 办理工作台 ----------
    function CaseTab(props) {
      const [item, setItem] = useState(props.caseItem || null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [draftText, setDraftText] = useState('');

      useEffect(() => {
        if (props.caseItem) setItem(props.caseItem);
      }, [props.caseItem]);

      useEffect(() => {
        if (item && item.drafts && item.drafts.length) setDraftText(item.drafts[0].content || '');
      }, [item]);

      const analyze = async () => {
        if (!item) return;
        setBusy(true);
        setError('');
        try {
          const result = await call('analyzeCase', { caseId: item.id });
          setItem(result.case);
          setDraftText(result.draft ? result.draft.content : '');
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      };

      const saveDraft = async () => {
        if (!item || !item.drafts || !item.drafts.length) return;
        try {
          await call('updateDraft', { draftId: item.drafts[0].id, content: draftText });
          setError('');
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      const send = async () => {
        if (!item || !item.drafts || !item.drafts.length) return;
        if (!confirm(`确认把这条答复发送到「${item.context.conversationTitle || ''}」？发送后会带 AI 标注。`)) return;
        setBusy(true);
        try {
          await call('updateDraft', { draftId: item.drafts[0].id, content: draftText });
          const result = await call('sendDraft', { draftId: item.drafts[0].id, confirm: true });
          if (result.ok) {
            alert(`已发送${result.messageUId ? `（${result.messageUId}）` : ''}`);
            const fresh = await call('getCase', { caseId: item.id });
            setItem(fresh);
          } else {
            setError(result.message || result.code || '发送失败');
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      };

      const makeFollowup = async () => {
        if (!item) return;
        if (!confirm('把这条草稿改成固定模板追问并自动发送？')) return;
        try {
          const result = await call('autoFollowup', { conversationId: item.context.conversationId, question: item.context.lastMessage || item.title });
          if (result.ok) alert('追问已自动发送');
          else alert(`未自动发送：${(result.reasons || []).join('；') || '不满足条件'}`);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      };

      if (!item) {
        return h('div', null,
          h(Empty, null, '在「消息整理」或「待办」里点「去办理」创建 Case'),
          h('div', { className: 'epcp-toolbar' },
            h(Btn, { onClick: async () => {
              try {
                const list = await call('listCases');
                if (list && list.length) setItem(list[0]);
                else setError('还没有 Case');
              } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
            } }, '打开最近一个 Case')
          ),
          error ? h('div', { className: 'epcp-error' }, error) : null
        );
      }

      const meta = (item.drafts && item.drafts[0] && item.drafts[0].aiMeta) || {};
      return h('div', null,
        h('div', { className: 'epcp-toolbar' },
          h('span', { className: 'epcp-card-title' }, item.title),
          h('span', { className: 'epcp-tag' }, projectName((props.config && props.config.projects) || [], item.projectId) || '未识别项目'),
          h('span', { className: 'epcp-meta' }, item.context.conversationTitle || ''),
          h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
          h(Btn, { variant: 'primary', onClick: analyze, disabled: busy }, busy ? '分析中…' : '重新生成')
        ),
        error ? h('div', { className: 'epcp-error' }, error) : null,
        item.context.lastMessage ? h('div', { className: 'epcp-note' }, item.context.lastMessage) : null,
        meta.evidence !== undefined ? h('div', { className: 'epcp-meta', style: { marginTop: '6px' } }, `代码命中 ${meta.evidence} 处${(meta.missing || []).length ? ` · 待补充：${meta.missing.join('；')}` : ''}`) : null,
        h('div', { style: { marginTop: '10px' } },
          h('textarea', { className: 'epcp-textarea', value: draftText, placeholder: '点「重新生成」让 AI 检索代码并起草答复', onChange: (e) => setDraftText(e.target.value) })
        ),
        h('div', { className: 'epcp-toolbar', style: { marginTop: '8px' } },
          h(Btn, { variant: 'primary', onClick: send, disabled: busy || !draftText.trim() }, '发送（人工确认）'),
          h(Btn, { onClick: saveDraft, disabled: busy || !draftText.trim() }, '保存草稿'),
          h(Btn, { onClick: makeFollowup, disabled: busy }, '改为追问')
        )
      );
    }

    // ---------- 审计 ----------
    function AuditTab() {
      const [rows, setRows] = useState([]);
      const [error, setError] = useState('');
      const load = useCallback(async () => {
        try {
          setRows(await call('listAudit', { limit: 300 }));
          setError('');
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }, []);
      useEffect(() => { load(); }, [load]);
      return h('div', null,
        h('div', { className: 'epcp-toolbar' },
          h(Btn, { onClick: load }, '刷新'),
          h('span', { className: 'epcp-meta' }, '发送、草稿、扫描、忽略与配置变更都在这里留痕')
        ),
        error ? h('div', { className: 'epcp-error' }, error) : null,
        rows.map((row) => h('div', { key: row.id, className: 'epcp-item' },
          h('div', { className: 'epcp-card-head' },
            h('span', { className: 'epcp-tag' }, row.action),
            h('span', { className: 'epcp-tag ' + (row.result === 'ok' ? 'epcp-tag-ok' : 'epcp-tag-warn') }, row.result),
            h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
            h('span', { className: 'epcp-meta' }, fmtTime(row.createdAt))
          ),
          h('div', { className: 'epcp-mono epcp-preview' }, row.target || ''),
          row.payload ? h('div', { className: 'epcp-mono epcp-meta', style: { marginTop: '4px' } }, JSON.stringify(row.payload).slice(0, 300)) : null
        ))
      );
    }

    // ---------- 设置 ----------
    function SettingsTab(props) {
      const [words, setWords] = useState('');
      const [message, setMessage] = useState('');
      const loaded = Boolean(props.config && Array.isArray(props.config.sensitiveWords));
      // 配置是异步拉取的，拿到后再回填，避免用空值覆盖掉已有词表
      useEffect(() => {
        if (loaded) setWords(props.config.sensitiveWords.join('、'));
      }, [loaded, props.config]);
      const save = async () => {
        if (!loaded) {
          setMessage('配置还没加载完，稍后再试');
          return;
        }
        try {
          const list = words.split(/[、,，\s]+/).map((word) => word.trim()).filter(Boolean);
          if (!list.length) {
            setMessage('敏感词不能为空：清空会让自动发送失去保护');
            return;
          }
          await call('updateSensitiveWords', { words: list });
          setMessage(`已保存 ${list.length} 个敏感词`);
        } catch (err) {
          setMessage(err instanceof Error ? err.message : String(err));
        }
      };
      // getSettings 返回 { config, projects, templates, sensitiveWords }，运行参数在 config 下
      const runtime = (props.config && props.config.config) || {};
      return h('div', null,
        h('div', { className: 'epcp-grid2' },
          h('div', { className: 'epcp-card' },
            h('div', { className: 'epcp-card-title' }, '运行配置'),
            h('div', { className: 'epcp-meta', style: { lineHeight: '1.9', marginTop: '6px' } },
              h('div', null, `MCP 端口：${runtime.mcpPort}`),
              h('div', null, `同步间隔：${runtime.syncIntervalSec} 秒`),
              h('div', null, `扫描间隔：${runtime.scanIntervalSec} 秒`),
              h('div', null, `每天任务条数：${runtime.perDayTasks}`),
              h('div', null, `自动追问：${runtime.autoFollowup ? '开启' : '关闭'}（单会话每日 ≤${runtime.autoFollowupDailyLimit} 条）`)
            ),
            h('div', { className: 'epcp-note', style: { marginTop: '8px' } }, '改这些要编辑插件的 cordis.patch.yml 配置后重启会话')
          ),
          h('div', { className: 'epcp-card' },
            h('div', { className: 'epcp-card-title' }, '自动发送敏感词'),
            h('textarea', { className: 'epcp-textarea', style: { minHeight: '90px', marginTop: '6px' }, value: words, onChange: (e) => setWords(e.target.value) }),
            h('div', { className: 'epcp-toolbar', style: { marginTop: '6px', marginBottom: 0 } },
              h(Btn, { variant: 'primary', onClick: save }, '保存'),
              message ? h('span', { className: 'epcp-meta' }, message) : null
            ),
            h('div', { className: 'epcp-note', style: { marginTop: '8px' } }, '正文命中任一敏感词时，自动追问会转人工确认')
          )
        ),
        h('div', { className: 'epcp-card', style: { marginTop: '10px' } },
          h('div', { className: 'epcp-card-title' }, '固定追问模板'),
          ((props.config && props.config.templates) || []).map((template) =>
            h('div', { key: template.id, className: 'epcp-item' },
              h('div', { className: 'epcp-card-title' }, template.name),
              h('div', { className: 'epcp-preview' }, template.text)
            )
          )
        ),
        h('div', { className: 'epcp-card', style: { marginTop: '10px' } },
          h('div', { className: 'epcp-card-title' }, '项目映射'),
          (((props.config && props.config.projects) || [])).map((project) =>
            h('div', { key: project.id, className: 'epcp-item' },
              h('div', { className: 'epcp-card-title' }, project.name),
              h('div', { className: 'epcp-meta' }, `别名：${(project.aliases || []).join('、')}`),
              h('div', { className: 'epcp-meta epcp-mono' }, `关键词：${(project.keywords || []).join(' ')}`)
            )
          )
        )
      );
    }

    // ---------- 面板 ----------
    const TABS = [
      { key: 'digest', label: '消息整理' },
      { key: 'todos', label: '待办' },
      { key: 'report', label: '任务清单' },
      { key: 'case', label: '办理工作台' },
      { key: 'audit', label: '审计' },
      { key: 'settings', label: '设置' }
    ];

    function Panel() {
      const [tab, setTab] = useState('digest');
      const [status, setStatus] = useState(null);
      const [config, setConfig] = useState(null);
      const [report, setReport] = useState(null);
      const [caseItem, setCaseItem] = useState(null);
      const [toast, setToast] = useState('');
      const [busy, setBusy] = useState(false);

      const loadStatus = useCallback(async () => {
        try {
          setStatus(await call('status'));
        } catch (error) {
          setStatus({ bridge: { ok: false, error: error instanceof Error ? error.message : String(error) } });
        }
      }, []);

      useEffect(() => {
        call('getSettings').then(setConfig).catch(() => {});
        loadStatus();
        const timer = setInterval(loadStatus, 20000);
        return () => clearInterval(timer);
      }, [loadStatus]);

      useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') closePanel();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, []);

      const syncNow = async () => {
        setBusy(true);
        setToast('正在同步…');
        try {
          const result = await call('sync', { force: true });
          setToast(result && result.skipped ? '已有同步在进行' : `同步完成，新增 ${(result && result.added) || 0} 条`);
          await loadStatus();
        } catch (error) {
          setToast(`同步失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
          setBusy(false);
        }
      };

      const createCaseFromConversation = async (card) => {
        try {
          const item = await call('createCase', { conversationId: card.conversationId });
          setCaseItem(item);
          setTab('case');
        } catch (error) {
          setToast(error instanceof Error ? error.message : String(error));
        }
      };

      const createCaseFromTodo = async (todo) => {
        try {
          const item = await call('createCase', { todoId: todo.id });
          setCaseItem(item);
          setTab('case');
        } catch (error) {
          setToast(error instanceof Error ? error.message : String(error));
        }
      };

      const bridgeOk = Boolean(status && status.bridge && status.bridge.ok);
      const patch = status && status.patch ? status.patch : null;

      return h('div', { className: 'epcp-page' },
        h('style', null, styles),
        h('div', { className: 'epcp-pageInner' },
          h('div', { className: 'epcp-head' },
            h('div', null,
              h('h2', { className: 'epcp-title' }, '新点通讯面板'),
              h('div', { className: 'epcp-sub' }, '聊天整理 · 待办 · 一键办理')
            ),
            h('span', { className: 'epcp-spacer', style: { flex: 1 } }),
            h('span', { className: 'epcp-meta' },
              h('span', { className: `epcp-dot ${bridgeOk ? 'epcp-dot-on' : 'epcp-dot-off'}` }),
              bridgeOk ? '客户端已连接' : '客户端未连接'
            ),
            h(Btn, { onClick: syncNow, disabled: busy }, busy ? '同步中…' : '立即同步'),
            h(Btn, { onClick: loadStatus }, '刷新'),
            h(Btn, { onClick: closePanel }, '返回对话')
          ),
          h('div', { className: 'epcp-tabs' },
            TABS.map((item) => h('button', {
              key: item.key,
              type: 'button',
              className: 'epcp-tab',
              'data-active': tab === item.key ? 'true' : 'false',
              onClick: () => setTab(item.key)
            }, item.label))
          ),
          h('div', { className: 'epcp-body' },
            tab === 'digest' ? h(DigestTab, {
              config,
              onTab: setTab,
              onReportGenerated: setReport,
              onCreateCase: createCaseFromConversation
            }) : null,
            tab === 'todos' ? h(TodosTab, { config, onCreateCaseFromTodo: createCaseFromTodo }) : null,
            tab === 'report' ? h(ReportTab, { config, report }) : null,
            tab === 'case' ? h(CaseTab, { config, caseItem }) : null,
            tab === 'audit' ? h(AuditTab, null) : null,
            tab === 'settings' ? h(SettingsTab, { config }) : null
          ),
          h('div', { className: 'epcp-status' },
            h('span', null, h('span', { className: `epcp-dot ${bridgeOk ? 'epcp-dot-on' : 'epcp-dot-off'}` }), bridgeOk ? '客户端已连接' : (status && status.bridge && status.bridge.error) || '客户端未连接'),
            h('span', null, `消息 ${status ? status.msgCount : '—'} 条`),
            h('span', null, `最近同步 ${status && status.lastSyncAt ? fmtTime(status.lastSyncAt) : '从未'}`),
            h('span', null, `发送补丁 ${patch && patch.message ? patch.message : '未知'}`),
            h('span', null, `模型 ${status && status.llm && status.llm.available ? '可用' : '不可用'}`),
            toast ? h('span', { className: 'epcp-meta' }, toast) : null
          )
        )
      );
    }

    // ---------- 侧边栏「更多」菜单入口 ----------
    function PanellistEntry() {
      const icon = h('svg', { className: 'epcp-menuIcon', viewBox: '0 0 36 36', 'aria-hidden': true },
        h('path', {
          d: 'M9.5 7.5h17a3.5 3.5 0 0 1 3.5 3.5v10a3.5 3.5 0 0 1-3.5 3.5H15l-5 4.2v-4.2h-.5A3.5 3.5 0 0 1 6 21V11a3.5 3.5 0 0 1 3.5-3.5Z',
          fill: 'currentColor',
          opacity: 0.9
        }),
        h('path', { d: 'M11.5 13.2h13', stroke: 'var(--dsw-alias-bg-base)', strokeWidth: 1.8, strokeLinecap: 'round' })
      );
      return h('button', {
        type: 'button',
        className: 'epcp-menuRow',
        title: '打开新点通讯面板',
        onClick: openPanel
      }, icon, h('span', null, '通讯面板'));
    }

    // ---------- 左上角入口 ----------
    function HeaderEntry() {
      return h('button', {
        type: 'button',
        className: 'epcp-nav',
        title: '打开新点通讯面板',
        'aria-label': '打开新点通讯面板',
        onClick: openPanel
      },
        h('svg', { className: 'epcp-glyph', viewBox: '0 0 36 36', 'aria-hidden': true },
          h('path', {
            d: 'M9.5 7.5h17a3.5 3.5 0 0 1 3.5 3.5v10a3.5 3.5 0 0 1-3.5 3.5H15l-5 4.2v-4.2h-.5A3.5 3.5 0 0 1 6 21V11a3.5 3.5 0 0 1 3.5-3.5Z',
            fill: 'currentColor',
            opacity: 0.9
          }),
          h('path', { d: 'M11.5 13.2h13', stroke: 'var(--dsw-alias-bg-base)', strokeWidth: 1.8, strokeLinecap: 'round' })
        ),
        h('span', null, '通讯')
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        resolveLayout(ctx);
        // 主面板：点入口后整页显示（不再以浮层盖住当前界面）
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel)
        );
        // 左上角入口：对话标题前的全局导航位，没有会话时也在
        ctx.slots.inject('conversation.header.leading', () =>
          ctx.slots.register({ name: 'conversation.header.leading' }, HeaderEntry)
        );
        // 侧边栏导航区的「更多」菜单里加一行，点它切换到完整面板页
        ctx.slots.inject('sidebar.panellist.actions', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist.actions', id: 'epoint-chat-panel', order: 10, label: () => '通讯面板' },
            PanellistEntry
          )
        );
      }
    };
  }
});
