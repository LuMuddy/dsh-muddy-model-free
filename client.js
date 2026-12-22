window.__ModuleLoader__.load({
  id: "dsh-muddy-model-free",
  factory(require) {
    const React = require("react")
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const SECTION_ID = "free-models"
    const API = "/dsh-muddy-model-free/api"
    const PROVIDERS_CACHE_KEY = "dsh-muddy-model-free:providers-cache:v1"
    // 设置页关闭就会卸载，刷新页面也会丢内存；把上一次快照放进 localStorage，
    // 再打开先用它画（含用量），后台刷新到了再替换。
    function readProvidersCache() {
      try {
        const parsed = JSON.parse(window.localStorage.getItem(PROVIDERS_CACHE_KEY) || "null")
        return Array.isArray(parsed) ? parsed : null
      } catch {
        return null
      }
    }
    let lastProviders = readProvidersCache()
    function saveProvidersCache(providers) {
      try { window.localStorage.setItem(PROVIDERS_CACHE_KEY, JSON.stringify(providers)) } catch { /* storage is optional */ }
    }
    function mergeProviderUsage(previous, next) {
      const oldById = new Map((previous ?? []).map((provider) => [provider.id, provider]))
      return next.map((provider) => {
        const old = oldById.get(provider.id)
        if (!old) return provider
        const oldAccounts = new Map((old.accounts ?? []).map((account) => [account.key, account]))
        const accounts = (provider.accounts ?? []).map((account) => {
          const before = oldAccounts.get(account.key)
          if (!before) return account
          return {
            ...account,
            ...(account.usage === undefined && before.usage !== undefined ? { usage: before.usage } : {}),
            ...(account.usagePercent === undefined && before.usagePercent !== undefined ? { usagePercent: before.usagePercent } : {}),
          }
        })
        return {
          ...provider,
          ...(provider.usageSummary === undefined && old.usageSummary !== undefined ? { usageSummary: old.usageSummary, usageSummaryPercent: old.usageSummaryPercent } : {}),
          ...(provider.accounts === undefined ? { accounts: old.accounts } : { accounts }),
        }
      })
    }
    const CSS = `
.dsh-muddy-settings { display:flex; flex-direction:column; gap:20px; max-width:760px; color:var(--dsw-alias-label-primary); font-size:14px; line-height:22px; }
.dsh-muddy-heading { margin:0; font-size:16px; line-height:24px; font-weight:600; }
.dsh-muddy-sub { margin:4px 0 0; color:var(--dsw-alias-label-tertiary); }
.dsh-muddy-group { border:0.5px solid var(--dsw-alias-settings-card-stroke); background:var(--dsw-alias-settings-card-fill); border-radius:var(--dsw-radius-xl); padding:16px; display:flex; flex-direction:column; gap:12px; }
.dsh-muddy-card-head { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.dsh-muddy-card-title { margin:0; font-size:14px; line-height:22px; font-weight:600; }
.dsh-muddy-group-toggle { appearance:none; border:0; background:transparent; color:inherit; font:inherit; padding:0; margin:0; display:inline-flex; align-items:center; gap:6px; cursor:pointer; border-radius:4px; }
.dsh-muddy-group-toggle:hover .dsh-muddy-group-chevron { border-top-color:var(--dsw-alias-label-primary); }
.dsh-muddy-group-toggle:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
.dsh-muddy-group-chevron { display:inline-block; width:0; height:0; border-left:4px solid transparent; border-right:4px solid transparent; border-top:6px solid var(--dsw-alias-label-secondary); transition:transform 0.15s ease; }
.dsh-muddy-group-chevron.closed { transform:rotate(-90deg); }
.dsh-muddy-group-sub { margin:0; color:var(--dsw-alias-label-tertiary); font-size:12px; }
.dsh-muddy-badge { display:inline-flex; align-items:center; gap:5px; border-radius:999px; padding:1px 8px; font-size:12px; line-height:18px; background:var(--dsw-alias-bg-module-platform); color:var(--dsw-alias-label-secondary); }
.dsh-muddy-badge::before { content:""; width:6px; height:6px; border-radius:50%; background:var(--dsw-alias-label-tertiary); }
.dsh-muddy-badge.connected { color:var(--dsw-alias-state-success-primary); }
.dsh-muddy-badge.connected::before { background:var(--dsw-alias-state-success-primary); }
.dsh-muddy-badge.connecting::before { background:var(--dsw-alias-state-warn-primary); }
.dsh-muddy-page-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; }
.dsh-muddy-modal-mask { position:fixed; inset:0; z-index:1000; background:rgba(0,0,0,0.35); display:flex; align-items:center; justify-content:center; padding:24px; }
.dsh-muddy-modal { width:min(560px,100%); max-height:80vh; overflow:auto; scrollbar-width:none; -ms-overflow-style:none; background:var(--dsw-alias-settings-card-fill); border:0.5px solid var(--dsw-alias-settings-card-stroke); border-radius:var(--dsw-radius-xl); padding:16px; display:flex; flex-direction:column; gap:12px; box-sizing:border-box; }
.dsh-muddy-modal::-webkit-scrollbar { display:none; }
.dsh-muddy-model-modal { height:min(80vh,760px); overflow:hidden; }
.dsh-muddy-modal-head { display:flex; justify-content:space-between; align-items:center; gap:12px; }
.dsh-muddy-status { margin:0; font-weight:500; }
.dsh-muddy-checkin { display:flex; align-items:center; flex-wrap:wrap; gap:8px; padding:8px 10px; border:0.5px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-md); }
.dsh-muddy-checkin-option { display:inline-flex; align-items:center; gap:4px; font-size:12px; color:var(--dsw-alias-label-secondary); }
.dsh-muddy-checkin-text { flex-basis:100%; color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:18px; }
.dsh-muddy-checkin-channel { cursor:pointer; }
.dsh-muddy-checkin-logs { flex-basis:100%; display:flex; flex-direction:column; gap:3px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.dsh-muddy-checkin-log { display:flex; gap:8px; flex-wrap:wrap; }
.dsh-muddy-detail, .dsh-muddy-note { margin:0; color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:18px; }
.dsh-muddy-actions { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.dsh-muddy-button { appearance:none; border:0.5px solid var(--dsw-alias-border-l3); background:transparent; color:var(--dsw-alias-label-primary); border-radius:var(--dsw-radius-md); min-height:32px; padding:4px 12px; font:inherit; font-size:13px; cursor:pointer; box-sizing:border-box; }
.dsh-muddy-button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
.dsh-muddy-button.primary { border-color:transparent; background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-label-primary-foreground); }
.dsh-muddy-button.primary:hover:not(:disabled) { background:var(--dsw-alias-button-primary-hover); }
.dsh-muddy-button.small { min-height:26px; padding:2px 9px; font-size:12px; line-height:18px; }
.dsh-muddy-chevron { display:inline-block; margin-right:4px; font-size:10px; line-height:1; }
.dsh-muddy-button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
.dsh-muddy-button:disabled { opacity:0.5; cursor:default; }
.dsh-muddy-failure { margin:0; border-radius:var(--dsw-radius-md); padding:8px 10px; background:var(--dsw-alias-bg-module-platform); color:var(--dsw-alias-state-error-primary); font-size:13px; white-space:pre-wrap; }
.dsh-muddy-account-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:6px; }
.dsh-muddy-account-row { display:flex; align-items:center; justify-content:space-between; gap:10px; border:0.5px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-md); padding:7px 10px; min-width:0; }
.dsh-muddy-account-main { min-width:0; flex:1; display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.dsh-muddy-account-text { font-size:13px; line-height:20px; overflow-wrap:anywhere; }
.dsh-muddy-account-meta { color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:18px; }
.dsh-muddy-account-meta.error { color:var(--dsw-alias-state-error-primary); }
.dsh-muddy-account-meta.warn { color:var(--dsw-alias-state-warn-primary); }
.dsh-muddy-account-usage { flex-basis:100%; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; }
.dsh-muddy-usage-summary { margin:0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; }
.dsh-muddy-usage-summary-block { display:flex; flex-direction:column; gap:6px; }
.dsh-muddy-progress { width:100%; height:6px; border-radius:999px; background:var(--dsw-alias-bg-module-platform); overflow:hidden; }
.dsh-muddy-account-main > .dsh-muddy-progress { flex-basis:100%; }
.dsh-muddy-progress-fill { height:100%; border-radius:999px; background:var(--dsw-alias-brand-primary); }
.dsh-muddy-account-actions { display:flex; gap:6px; flex:none; }
.dsh-muddy-fold { margin-top:2px; }
.dsh-muddy-fold > summary { cursor:pointer; color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:20px; user-select:none; }
.dsh-muddy-fold > summary:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
.dsh-muddy-models { list-style:none; margin:8px 0 0; padding:0; display:grid; grid-template-columns:repeat(auto-fill,minmax(220px,1fr)); gap:8px; }
.dsh-muddy-model { border:0.5px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-md); padding:8px 10px; min-width:0; }
.dsh-muddy-model-id { font-family:var(--dsw-font-family-mono, ui-monospace, monospace); font-size:12px; line-height:18px; overflow-wrap:anywhere; }
.dsh-muddy-model-meta { color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:18px; margin-top:1px; }
.dsh-muddy-model-config-head { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; }
.dsh-muddy-group-top { display:flex; align-items:flex-start; justify-content:space-between; flex-wrap:wrap; gap:10px 16px; }
.dsh-muddy-group-title { min-width:0; flex:1 1 280px; }
.dsh-muddy-model-config { border-top:none; padding-top:0; display:flex; flex-direction:column; gap:8px; align-items:flex-end; flex:0 0 auto; margin-left:auto; }
.dsh-muddy-model-config.open { align-items:stretch; flex:0 0 100%; margin-left:0; border-top:0.5px solid var(--dsw-alias-border-l3); padding-top:10px; }
.dsh-muddy-model-config-summary { color:var(--dsw-alias-label-tertiary); font-size:12px; line-height:18px; }
.dsh-muddy-model-options { display:grid; grid-template-columns:repeat(auto-fill,minmax(210px,1fr)); gap:4px 10px; margin:0; padding:8px 10px; border:0.5px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-md); flex:1 1 auto; min-height:0; overflow-y:auto; }
.dsh-muddy-model-option { display:flex; align-items:flex-start; gap:6px; min-width:0; padding:3px 0; cursor:pointer; }
.dsh-muddy-model-option input { margin:3px 0 0; flex:none; accent-color:var(--dsw-alias-brand-primary); }
.dsh-muddy-model-option-text { min-width:0; display:flex; flex-direction:column; gap:1px; }
.dsh-muddy-model-option-id { font-family:var(--dsw-font-family-mono, ui-monospace, monospace); font-size:12px; line-height:18px; overflow-wrap:anywhere; }
.dsh-muddy-empty { margin:0; color:var(--dsw-alias-label-tertiary); }
`

    function textOf(value, ctx) {
      if (value === undefined || value === null) return ""
      if (typeof value === "string") return value
      try {
        if (typeof ctx.locale?.resolveText === "function") return ctx.locale.resolveText(value)
      } catch { /* fall through */ }
      return value.en ?? value.zh ?? Object.values(value)[0] ?? ""
    }

    function badgeClass(phase) {
      if (phase === "connected") return "dsh-muddy-badge connected"
      if (phase === "connecting" || phase === "checking") return "dsh-muddy-badge connecting"
      return "dsh-muddy-badge"
    }

    function modelConfigOpenKey(providerId) {
      return `dsh-muddy-model-free:model-config-open:${providerId}`
    }

    function readModelConfigOpen(providerId) {
      try { return window.localStorage.getItem(modelConfigOpenKey(providerId)) === "1" } catch { return false }
    }

    function groupOpenKey(providerId) {
      return `dsh-muddy-model-free:group-open:${providerId}`
    }

    function readGroupOpen(providerId) {
      try { return window.localStorage.getItem(groupOpenKey(providerId)) !== "0" } catch { return true }
    }

    function Button({ button, ctx, busy, onClick }) {
      const click = () => {
        if (busy) return
        const confirm = button.confirm
        if (confirm && !window.confirm(`${textOf(confirm.title, ctx)}\n\n${textOf(confirm.body, ctx)}`)) return
        onClick(button)
      }
      return h("button", {
        type: "button",
        className: `dsh-muddy-button${button.variant === "primary" ? " primary" : ""}${button.small ? " small" : ""}`,
        disabled: busy,
        onClick: click,
      }, textOf(button.label, ctx))
    }

    function ProgressBar({ percent, label }) {
      const value = Math.max(0, Math.min(100, Number(percent) || 0))
      return h("div", {
        className: "dsh-muddy-progress",
        role: "progressbar",
        "aria-label": label,
        "aria-valuemin": 0,
        "aria-valuemax": 100,
        "aria-valuenow": Math.round(value),
      }, h("div", { className: "dsh-muddy-progress-fill", style: { width: `${value}%` } }))
    }

    function ModelConfigurator({ provider, ctx, busy, act }) {
      const config = provider.modelConfig
      const [open, setOpen] = useState(() => readModelConfigOpen(provider.id))
      const [draft, setDraft] = useState(() => readModelConfigOpen(provider.id) ? (config?.selected ?? []) : [])
      const [localError, setLocalError] = useState("")
      const [saving, setSaving] = useState(false)
      useEffect(() => {
        try { window.localStorage.setItem(modelConfigOpenKey(provider.id), open ? "1" : "0") } catch { /* storage is optional */ }
      }, [open, provider.id])
      if (!config) return null
      const allIds = config.options.map((option) => option.id)
      const openPanel = () => {
        setDraft(config.selected)
        setLocalError("")
        setOpen(true)
      }
      const toggle = (id) => {
        setDraft((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
        setLocalError("")
      }
      const cancel = () => {
        setDraft(config.selected)
        setLocalError("")
        setOpen(false)
      }
      const save = async () => {
        if (draft.length === 0) {
          setLocalError(textOf(config.empty, ctx))
          return
        }
        setSaving(true)
        setLocalError("")
        const ok = await act(provider.id, config.saveAction, undefined, { models: draft })
        setSaving(false)
        if (ok) setOpen(false)
      }
      return h(React.Fragment, null,
        h("div", { className: `dsh-muddy-model-config${open ? " open" : ""}` },
          h("button", {
            type: "button",
            className: "dsh-muddy-button small",
            disabled: busy || saving,
            "aria-expanded": open,
            onClick: open ? cancel : openPanel,
          },
          h("span", { className: "dsh-muddy-chevron", "aria-hidden": "true" }, open ? "▴" : "▾"),
          `${textOf(config.title, ctx)} · ${textOf(config.summary, ctx)}`),
        ),
        open && h("div", {
          className: "dsh-muddy-modal-mask",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": `${textOf(provider.title, ctx)} ${textOf(config.title, ctx)}`,
          onClick: (event) => { if (event.target === event.currentTarget) cancel() },
        },
          h("div", { className: "dsh-muddy-modal dsh-muddy-model-modal" },
            h("div", { className: "dsh-muddy-modal-head" },
              h("span", { className: "dsh-muddy-card-title" }, `${textOf(provider.title, ctx)} ${textOf(config.title, ctx)}`),
              h("button", {
                type: "button",
                className: "dsh-muddy-button small",
                onClick: cancel,
              }, "关闭"),
            ),
            h("p", { className: "dsh-muddy-detail" }, textOf(config.description, ctx)),
            localError !== "" && h("p", { className: "dsh-muddy-failure", role: "alert" }, localError),
            h("div", { className: "dsh-muddy-model-options" },
              ...config.options.map((option) => h("label", { key: option.id, className: "dsh-muddy-model-option" },
                h("input", {
                  type: "checkbox",
                  checked: draft.includes(option.id),
                  onChange: () => toggle(option.id),
                }),
                h("span", { className: "dsh-muddy-model-option-text" },
                  h("span", { className: "dsh-muddy-model-option-id" }, option.id),
                  option.meta !== undefined && h("span", { className: "dsh-muddy-model-meta" }, textOf(option.meta, ctx)),
                ),
              )),
            ),
            h("div", { className: "dsh-muddy-actions" },
              h("button", {
                type: "button",
                className: "dsh-muddy-button small",
                disabled: busy || saving,
                onClick: () => setDraft(draft.length === allIds.length ? [] : allIds),
              }, draft.length === allIds.length ? textOf(config.selectNone, ctx) : textOf(config.selectAll, ctx)),
              h("button", {
                type: "button",
                className: "dsh-muddy-button small",
                disabled: busy || saving,
                onClick: cancel,
              }, textOf(config.cancel, ctx)),
              h("button", {
                type: "button",
                className: "dsh-muddy-button small primary",
                disabled: busy || saving,
                onClick: () => void save(),
              }, textOf(config.save, ctx)),
            ),
          ),
        ),
      )
    }

    function CheckinConfig({ providers, ctx, busy, act, onClose }) {
      const supported = (providers ?? []).filter((provider) => provider.checkin !== undefined)
      const [enabled, setEnabled] = useState(() => Object.fromEntries(
        supported.map((provider) => [provider.id, Boolean(provider.checkin.enabled)]),
      ))
      const [time, setTime] = useState(() => supported[0]?.checkin?.time ?? "09:00")
      const [expanded, setExpanded] = useState(null)
      const setOne = (id, on) => setEnabled((current) => ({ ...current, [id]: on }))
      const save = async () => {
        for (const provider of supported) {
          await act(provider.id, provider.checkin.saveAction, undefined, {
            checkinEnabled: enabled[provider.id] !== false,
            checkinTime: time,
          })
        }
      }
      return h("div", {
        className: "dsh-muddy-modal-mask",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "签到",
        onClick: (event) => { if (event.target === event.currentTarget) onClose() },
      },
        h("div", { className: "dsh-muddy-modal" },
          h("div", { className: "dsh-muddy-modal-head" },
            h("span", { className: "dsh-muddy-card-title" }, "签到"),
            h("button", {
              type: "button",
              className: "dsh-muddy-button small",
              onClick: onClose,
            }, "关闭"),
          ),
          h("div", { className: "dsh-muddy-checkin" },
            h("label", { className: "dsh-muddy-checkin-option" },
              "签到时间 ",
              h("input", {
                type: "time",
                value: time,
                onChange: (event) => setTime(event.target.value),
              }),
            ),
            h("button", {
              type: "button",
              className: "dsh-muddy-button small",
              disabled: busy,
              onClick: () => void save(),
            }, "保存"),
          ),
          ...(providers ?? []).map((provider) => {
            const checkin = provider.checkin
            return h("div", { key: provider.id, className: "dsh-muddy-checkin" },
              h("label", { className: "dsh-muddy-checkin-option" },
                h("input", {
                  type: "checkbox",
                  disabled: checkin === undefined,
                  checked: checkin !== undefined && enabled[provider.id] !== false,
                  onChange: (event) => setOne(provider.id, event.target.checked),
                }),
                h("span", {
                  className: "dsh-muddy-checkin-channel",
                  onClick: (event) => {
                    event.preventDefault()
                    setExpanded((current) => current === provider.id ? null : provider.id)
                  },
                }, textOf(provider.title, ctx), expanded === provider.id ? " ▴" : " ▾"),
                checkin === undefined ? "（不支持签到）" : "",
              ),
              checkin !== undefined && h("button", {
                type: "button",
                className: "dsh-muddy-button small",
                disabled: busy,
                onClick: () => void act(provider.id, checkin.action),
              }, textOf(checkin.action.label, ctx)),
              checkin !== undefined && checkin.text !== undefined
                && h("span", { className: "dsh-muddy-checkin-text" }, textOf(checkin.text, ctx)),
              checkin !== undefined && expanded === provider.id && h("div", { className: "dsh-muddy-checkin-logs" },
                (checkin.logs ?? []).length === 0
                  ? h("span", null, "暂无签到日志，点「立即签到」后查看。")
                  : checkin.logs.map((row) => h("div", { key: row.key, className: "dsh-muddy-checkin-log" },
                    h("span", null, textOf(row.label, ctx)),
                    h("span", null, textOf(row.text, ctx)),
                    row.time !== undefined && h("span", null, row.time),
                  )),
              ),
            )
          }),
        ),
      )
    }

    function ProviderGroup({ provider, ctx, busy, act }) {
      const accounts = provider.accounts ?? []
      const [open, setOpen] = useState(() => readGroupOpen(provider.id))
      useEffect(() => {
        try { window.localStorage.setItem(groupOpenKey(provider.id), open ? "1" : "0") } catch { /* storage is optional */ }
      }, [open, provider.id])
      const title = textOf(provider.title, ctx)
      return h("section", { className: `dsh-muddy-group${open ? "" : " collapsed"}`, "aria-label": title },
        h("div", { className: "dsh-muddy-group-top" },
          h("div", { className: "dsh-muddy-group-title" },
            h("div", { className: "dsh-muddy-card-head" },
              h("button", {
                type: "button",
                className: "dsh-muddy-group-toggle",
                "aria-expanded": open,
                "aria-label": `${open ? "收起" : "展开"} ${title}`,
                onClick: () => setOpen((value) => !value),
              },
                h("span", { className: `dsh-muddy-group-chevron${open ? "" : " closed"}`, "aria-hidden": "true" }),
                h("span", { className: "dsh-muddy-card-title" }, title),
              ),
              provider.badge !== undefined && h("span", { className: badgeClass(provider.phase) }, textOf(provider.badge, ctx)),
            ),
            open && provider.subtitle !== undefined && h("p", { className: "dsh-muddy-group-sub" }, textOf(provider.subtitle, ctx)),
          ),
          open && provider.modelConfig && h(ModelConfigurator, { provider, ctx, busy, act }),
        ),
        open && h(React.Fragment, null,
          provider.status !== undefined && h("p", { className: "dsh-muddy-status" }, textOf(provider.status, ctx)),
          provider.usageSummary !== undefined && h("div", { className: "dsh-muddy-usage-summary-block" },
            h("p", { className: "dsh-muddy-usage-summary" }, textOf(provider.usageSummary, ctx)),
            provider.usageSummaryPercent !== undefined && h(ProgressBar, { percent: provider.usageSummaryPercent, label: "总用量进度" }),
          ),
          provider.detail !== undefined && h("p", { className: "dsh-muddy-detail" }, textOf(provider.detail, ctx)),
          provider.error !== undefined && provider.error !== "" && h("p", { className: "dsh-muddy-failure", role: "alert" }, String(provider.error)),
          (provider.actions ?? []).length > 0 && h("div", { className: "dsh-muddy-actions" },
            ...provider.actions.map((button) => h(Button, {
              key: button.id,
              button,
              ctx,
              busy,
              onClick: (pressed) => void act(provider.id, pressed),
            })),
          ),
          accounts.length > 0 && h("ul", { className: "dsh-muddy-account-list" },
            ...accounts.map((account) => h("li", { className: "dsh-muddy-account-row", key: account.key ?? textOf(account.label, ctx) },
              h("div", { className: "dsh-muddy-account-main" },
                h("span", { className: "dsh-muddy-account-text" }, textOf(account.label, ctx)),
                account.badge !== undefined && h("span", { className: badgeClass("connected") }, textOf(account.badge, ctx)),
                account.meta !== undefined && h("span", { className: `dsh-muddy-account-meta${account.tone ? ` ${account.tone}` : ""}` }, textOf(account.meta, ctx)),
                account.usagePercent !== undefined && h(ProgressBar, { percent: account.usagePercent, label: `${textOf(account.label, ctx)} 用量进度` }),
                account.usage !== undefined && h("span", { className: "dsh-muddy-account-usage" }, textOf(account.usage, ctx)),
              ),
              (account.actions ?? []).length > 0 && h("div", { className: "dsh-muddy-account-actions" },
                ...account.actions.map((button) => h(Button, {
                  key: button.id,
                  button: { ...button, small: true },
                  ctx,
                  busy,
                  onClick: (pressed) => void act(provider.id, pressed, account.key),
                })),
              ),
            )),
          ),
        ),
      )
    }

    function FreeProvidersSection({ ctx }) {
      const [providers, setProviders] = useState(() => lastProviders)
      const [error, setError] = useState("")
      const [actionError, setActionError] = useState("")
      const [busy, setBusy] = useState(false)
      const [showCheckin, setShowCheckin] = useState(false)

      const load = useCallback(async () => {
        try {
          const response = await fetch(`${API}/state`, { cache: "no-store" })
          const data = await response.json().catch(() => undefined)
          if (!response.ok || data?.ok === false) throw new Error(data?.message ?? `HTTP ${response.status}`)
          const merged = mergeProviderUsage(lastProviders, data.providers)
          lastProviders = merged
          saveProvidersCache(merged)
          setProviders(merged)
          setError("")
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        }
      }, [])

      useEffect(() => {
        let alive = true
        void load()
        const timer = window.setInterval(() => { if (alive) void load() }, 1200)
        return () => {
          alive = false
          window.clearInterval(timer)
        }
      }, [load])

      const act = useCallback(async (provider, actionOrButton, account, extra) => {
        setActionError("")
        setBusy(true)
        const action = typeof actionOrButton === "string" ? actionOrButton : actionOrButton.id
        try {
          const response = await fetch(`${API}/action`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              provider,
              action,
              ...(account === undefined ? {} : { account }),
              ...(extra ?? {}),
            }),
          })
          const data = await response.json().catch(() => undefined)
          if (!response.ok || data?.ok === false) throw new Error(data?.message ?? `HTTP ${response.status}`)
          await load()
          return true
        } catch (failure) {
          setActionError(failure?.message ?? String(failure))
          return false
        } finally {
          setBusy(false)
        }
      }, [load])

      return h("div", { className: "dsh-muddy-settings" },
        h("style", null, CSS),
        h("div", { className: "dsh-muddy-page-head" },
          h("div", null,
            h("h1", { className: "dsh-muddy-heading" }, "免费模型"),
            h("p", { className: "dsh-muddy-sub" }, "按运营商分组管理多个账号和用量。每个运营商独立登录，互不影响。"),
          ),
          h("button", {
            type: "button",
            className: "dsh-muddy-button",
            onClick: () => setShowCheckin((value) => !value),
          }, "签到"),
        ),
        error !== "" && h("p", { className: "dsh-muddy-failure", role: "alert" }, error),
        actionError !== "" && h("p", { className: "dsh-muddy-failure", role: "alert" }, actionError),
        showCheckin && providers !== null
          && h(CheckinConfig, { providers, ctx, busy, act, onClose: () => setShowCheckin(false) }),
        providers === null
          ? h("p", { className: "dsh-muddy-empty" }, "正在读取运营商列表…")
          : h(React.Fragment, null,
            providers.length === 0
              ? h("p", { className: "dsh-muddy-empty" }, "还没有注册运营商。")
              : providers.map((provider) => h(ProviderGroup, {
                key: provider.id,
                provider,
                ctx,
                busy,
                act,
              })),
          ),
      )
    }

    function apply(ctx) {
      const Section = (props) => h(FreeProvidersSection, { ...props, ctx })
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section",
        id: SECTION_ID,
        order: 15,
        label: () => textOf({ zh: "免费模型", en: "Free models" }, ctx),
      }, Section))
    }

    return { name: "dsh-muddy-model-free-client", inject: ["slots", "locale"], apply }
  },
})
