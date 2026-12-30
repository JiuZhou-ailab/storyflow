// input: The control an AI-driven click, key press or form submit is about to reach
// output: Which kind of user-only action it is, or null for ordinary page interaction
// pos: Shared rule for "stop and wait for the user"; used by the browser tool gate and the guest preload guard

export type SensitiveActionKind = 'publish' | 'payment' | 'account' | 'login'

/**
 * How the control is being triggered. `enter` is a plain Enter, `submit-key` is Ctrl/Cmd+Enter.
 */
export type ActionTrigger = 'click' | 'drag' | 'enter' | 'submit-key'

export interface ControlDescriptor {
  tag: string
  role: string
  type: string
  /** Visible text, accessible label, value and title. Never the content of an editable field. */
  labels: string[]
  /** Set only for a link that loads another document. Following it changes nothing by itself. */
  linkUrl: string
  pageUrl: string
  /** Activating it submits a form. */
  submits: boolean
  /** The control belongs to a search field or search form. */
  search: boolean
  /** The surrounding form asks for a password, one-time code or card number. */
  credentialForm: boolean
  /** Text of the enclosing dialog, or of the small widget around a drag handle. */
  context: string
  /** The key press happened inside a multi-line editor. */
  multiline: boolean
}

/**
 * Describe what an interaction with `start` would activate.
 *
 * This function is also stringified and evaluated inside pages through CDP, so
 * it must stay self-contained: no imports, no references to module scope.
 */
export function describeControls(start: Element | null, trigger: ActionTrigger): ControlDescriptor[] {
  const ACTIONABLE = 'button, a, input, select, textarea, summary, label, option, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="option"], [role="switch"], [role="checkbox"], [role="radio"], [contenteditable=""], [contenteditable="true"]'
  const BUTTONS = 'button, [role="button"], input[type="submit"], input[type="button"], input[type="image"]'
  const clean = (value: unknown, limit: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
  const parentOf = (node: Element): Element | null => {
    if (node.parentElement) return node.parentElement
    const root = node.getRootNode()
    return root instanceof ShadowRoot ? root.host : null
  }
  const closest = (node: Element | null, selector: string): Element | null => {
    for (let current = node; current; current = parentOf(current)) {
      if (current.matches(selector)) return current
    }
    return null
  }
  const visible = (node: Element) => node.getClientRects().length > 0
  const text = (node: Element, limit: number) => clean((node as HTMLElement).innerText ?? node.textContent, limit)
  const isEditable = (node: Element) => {
    if ((node as HTMLElement).isContentEditable) return true
    const tag = node.tagName.toLowerCase()
    if (tag === 'textarea') return true
    return tag === 'input' && !/^(button|submit|image|reset|checkbox|radio|file|range|color)$/.test((node as HTMLInputElement).type)
  }

  const describe = (origin: Element, multiline = false): ControlDescriptor => {
    let control = closest(origin, ACTIONABLE)
    if (!control) {
      // Script-driven sites use plain elements as buttons. Take the outermost
      // element that still shows nothing but this label.
      control = origin
      const label = text(origin, 80)
      for (let next = parentOf(control), depth = 0; next && depth < 3; next = parentOf(next), depth += 1) {
        if (text(next, 80) !== label) break
        control = next
      }
    }
    const tag = control.tagName.toLowerCase()
    const input = tag === 'input' ? control as HTMLInputElement : null
    const type = clean(input?.type ?? (tag === 'button' ? (control as HTMLButtonElement).type : ''), 20).toLowerCase()
    const editable = isEditable(control)
    const form = (control as HTMLButtonElement).form ?? closest(control, 'form') as HTMLFormElement | null
    const link = closest(control, 'a[href]') as HTMLAnchorElement | null
    let linkUrl = ''
    if (link && /^https?:$/.test(link.protocol)) {
      const here = location.href.split('#')[0]
      if (link.href.split('#')[0] !== here) linkUrl = link.href.slice(0, 500)
    }
    const labels = editable ? [] : [
      control.getAttribute('aria-label'),
      text(control, 80),
      input && /^(button|submit|reset)$/.test(type) ? input.value : '',
      control.getAttribute('title'),
      input?.alt,
      control.querySelector('img[alt]')?.getAttribute('alt'),
    ].map(value => clean(value, 80)).filter((value, index, all) => value && all.indexOf(value) === index)

    const scope: ParentNode = form ?? document
    const credentialForm = Boolean(form) && Array.from(scope.querySelectorAll('input')).some(field =>
      visible(field) && (field.type === 'password'
        || /one-time-code|cc-(number|csc|exp)/i.test(field.autocomplete)
        || /otp|passcode|verif|sms|captcha|验证码|校验码/i.test([field.name, field.id, field.placeholder, field.getAttribute('aria-label')].join(' '))))
    const searchField = (node: Element | null) => Boolean(node && (
      (node as HTMLInputElement).type === 'search'
      || /^(search|q|query|keyword|keywords|wd|kw)$/i.test((node as HTMLInputElement).name ?? '')
      || /searchbox/i.test(node.getAttribute('role') ?? '')
      || /搜索|search/i.test([node.getAttribute('placeholder'), node.getAttribute('aria-label')].join(' '))))
    const fields = form ? Array.from(form.querySelectorAll('input, textarea')).filter(field => isEditable(field) && visible(field)) : []
    const search = Boolean(closest(control, '[role="search"], search'))
      || searchField(editable ? control : null)
      || (fields.length > 0 && fields.every(searchField))

    let context = ''
    const dialog = closest(control, 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]')
    if (dialog) context = text(dialog, 300)
    if (trigger === 'drag') {
      for (let node: Element | null = control, depth = 0; node && depth < 5; node = parentOf(node), depth += 1) {
        const around = text(node, 81)
        if (around.length > 80) break
        if (around) context = around
      }
    }
    return {
      tag, type, labels, linkUrl, search, credentialForm, context, multiline,
      role: clean(control.getAttribute('role'), 30).toLowerCase(),
      pageUrl: location.href.slice(0, 500),
      submits: Boolean(form) && ((tag === 'button' && type === 'submit') || type === 'submit' || type === 'image'),
    }
  }

  if (!start) return []
  if (trigger === 'click' || trigger === 'drag') {
    if (start.tagName.toLowerCase() === 'form') {
      const button = start.querySelector('button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]')
      return [button ? describe(button) : { ...describe(start), submits: true }]
    }
    return [describe(start)]
  }

  // A key press acts on the focused control; inside a field it acts on the
  // button that would submit that field.
  if (!isEditable(start)) return start === document.body ? [] : [describe(start)]
  const own = describe(start)
  if (own.search) return []
  const multiline = start.tagName.toLowerCase() !== 'input'
  const form = (start as HTMLInputElement).form ?? null
  if (!multiline && form) {
    const button = form.querySelector('button:not([type="button"]):not([type="reset"]), input[type="submit"], input[type="image"]')
    if (button) return [describe(button)]
  }
  for (let node = parentOf(start), depth = 0; node && depth < 6; node = parentOf(node), depth += 1) {
    const buttons = Array.from(node.querySelectorAll(BUTTONS)).filter(visible)
    if (buttons.length > 0) return buttons.slice(0, 12).map(button => describe(button, multiline))
  }
  return own.credentialForm ? [{ ...own, submits: true }] : []
}

const NOT_AN_ACTION = /(方式|记录|说明|须知|帮助|教程|历史|规则|协议|明细|指南|问题|管理|统计|列表|时间|状态|失败|成功)$/

const PUBLISH = [
  /^(立即|确认|确定|确定并|一键|直接|马上|定时|继续|仍要|重新|批量|保存并)?(发布|发表|群发|发送|投稿|推送|发帖|发文|发微博|发动态|发说说|发朋友圈|转发|提交审核|提交发布|开始直播)(并群发|并通知)?(文章|笔记|视频|作品|动态|内容|帖子|评论|回复|留言|消息|私信|邮件|图文|微博|弹幕|到.{1,8})?$/,
  /^(confirm (and )?|schedule |save and |save & )?(publish|post|send|tweet|repost|retweet|submit for review|go live)( (now|all|it|post|article|story|draft|tweet|message|email|comment|reply|update|anyway|review|to .{1,30}))?$/i,
]
/** These open a composer on many sites. They publish only when they submit a form. */
const PUBLISH_ON_SUBMIT = /^(评论|回复|留言|提交|确认提交|comment|reply|add comment|submit)$/i
const SEND = /^(发送|send|send message|发送消息)$/i

const PAYMENT = [
  /^(立即|确认|确认并|去|马上|继续|同意并|微信|支付宝|扫码)?(支付|付款|付费|购买|抢购|下单|结算|充值|打赏|赞赏|续费|订购|转账|提现|买单|提交订单|确认订单|确认收货|开通会员|开通服务)/,
  /^(立即|确认)(开通|订阅)/,
  /^(pay|pay now|pay (with|by|via) .{1,30}|pay [\p{Sc}\d].*|buy|buy now|buy it now|check ?out|proceed to checkout|place( your| my)? order|purchase|donate|donate now|send money|transfer funds|withdraw|top ?up|(confirm|complete)( your| my)? (payment|purchase|order|and pay)|subscribe and pay)$/iu,
]

const ACCOUNT = [
  /(修改|更改|更换|重置|设置|找回)(登录|支付|交易)?(密码|口令)/,
  /(修改|更改|更换|换绑|绑定|解绑|解除绑定)(手机|手机号|手机号码|邮箱|微信|银行卡|支付宝|QQ)/,
  /(注销|删除|停用|冻结)(我的|当前)?(账号|帐号|账户|帐户)/,
  /^(保存|修改|更新|确认修改)(个人|账号|帐号|账户|安全|隐私)(资料|信息|设置)$/,
  /^(同意并授权|确认授权|同意授权|授权|授权登录|取消授权|撤销授权)$/,
  /^(change|reset|update|set)( your| my)? (password|email|email address|phone|phone number|username)$/i,
  /^(delete|close|deactivate|disable)( your| my| this)? account$/i,
  /^(save|update) (account|profile|security|privacy|notification)( settings| changes)?$/i,
  /^(authorize|allow access|revoke access|revoke|(enable|disable|turn on|turn off) (two.factor|2fa|mfa).{0,30})$/i,
]
/** Many sites sign out on a plain link, so these count even when they navigate. */
const SIGN_OUT = /^(退出登录|退出账号|退出帐号|切换账号|切换帐号|(log ?out|sign ?out)( of .{1,30})?)$/i
const ACCOUNT_PAGE = /(^|[/.#_-])(settings?|accounts?|profile|security|privacy|preferences|password|user-?center|usercenter)([/.?#&_-]|$)/i
const SAVE = /^(保存|保存修改|保存更改|保存设置|更新|确认|确定|提交|应用|save|save changes|update|confirm|submit|apply|apply changes)$/i

const LOGIN = [
  /^(立即|一键|本机|手机|手机号|账号|帐号|密码|短信|验证码|扫码|微信|QQ|微博|支付宝|快捷|免费|确认|同意并|同意协议并|去|使用.{1,8})*(登录|登陆|登入|注册)(账号|帐号|并绑定|[/／或]注册)?$/i,
  /(获取|发送|重新获取|重新发送|接收).{0,4}(验证码|校验码|动态码|动态密码)/,
  /(滑块|人机|安全|身份|人脸)(验证|认证|识别)$|我不是机器人|(按住|拖动|滑动|向右滑).{0,10}(滑块|验证|完成|拼图)|点击(按钮)?.{0,4}验证|^开始验证$/,
  /^(log ?in|sign ?in|sign ?up|register|register now|create( an| my| your)? account|(log ?in|sign ?in|sign ?up|continue) with .{1,30})$/i,
  /^(send|get|resend|request)( me)?( a| the| new)*( sms| verification| security| login)? (code|otp|passcode)( again)?$/i,
  /^(verify|verify (you are|you're) .{1,20}|verify( your)? (code|phone|email|identity|account|it's you)|i'?m not a robot)$/i,
  /(slide|drag).{0,24}(verify|verification|puzzle|unlock)/i,
]
/** Buttons that only finish whatever their form or dialog is about. */
const CONFIRM = /^(确认|确定|继续|下一步|提交|完成|同意|是|好|ok|yes|confirm|continue|next|submit|done|agree)$/i
const DIALOG_KINDS: Array<[SensitiveActionKind, RegExp]> = [
  ['payment', /(支付|付款|扣款|扣费|购买|充值|转账|打赏)|\b(pay|payment|purchase|charge[ds]?)\b/i],
  ['account', /(注销|删除|解绑|换绑).{0,6}(账号|帐号|账户|手机|邮箱)|退出登录|修改密码|\b(delete|close|deactivate) (your |this |my )?account\b/i],
  ['publish', /(发布|发表|群发|投稿|发送)|\b(publish|post this|send this)\b/i],
]

const PASSIVE_ROLES = new Set(['tab', 'option', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'listbox'])

function normalizeLabel(label: string): string {
  const text = label
    // Icons, counters and arrows around a label do not change what it does.
    .replace(/[^\p{L}\p{N}\p{Sc}'’&/／. ]+/gu, ' ')
    .replace(/’/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
  return /\p{Script=Han}/u.test(text) ? text.replace(/(?<=\p{Script=Han}) | (?=\p{Script=Han})/gu, '') : text
}

function matchesAny(patterns: RegExp[], labels: string[]): boolean {
  return labels.some(label => patterns.some(pattern => pattern.test(label)))
}

function classifyControl(control: ControlDescriptor, trigger: ActionTrigger): SensitiveActionKind | null {
  const context = normalizeLabel(control.context)
  if (trigger === 'drag') return matchesAny(LOGIN, [context, ...control.labels.map(normalizeLabel)]) ? 'login' : null

  if (['label', 'select', 'option', 'textarea'].includes(control.tag)) return null
  if (PASSIVE_ROLES.has(control.role) || ['checkbox', 'radio', 'file', 'range', 'color', 'reset'].includes(control.type)) return null

  // Long text is an article title or a card, not a button label.
  const labels = control.labels.map(normalizeLabel).filter(label => label && label.length <= 40 && !NOT_AN_ACTION.test(label))
  if (labels.some(label => SIGN_OUT.test(label))) return 'account'
  // Moving to another page changes nothing. The page it opens is checked again.
  if (control.linkUrl || control.search) return null
  // A plain Enter in an editor is a line break unless the editor is a chat box.
  if (control.multiline && trigger === 'enter') return labels.some(label => SEND.test(label)) ? 'publish' : null

  if (matchesAny(LOGIN, labels) || (control.submits && control.credentialForm)) return 'login'
  if (matchesAny(PAYMENT, labels)) return 'payment'
  if (matchesAny(ACCOUNT, labels)) return 'account'
  if (matchesAny(PUBLISH, labels)) return 'publish'

  const page = pagePath(control.pageUrl)
  if (ACCOUNT_PAGE.test(page) && (control.role === 'switch' || labels.some(label => SAVE.test(label)))) return 'account'
  if (control.context && labels.some(label => CONFIRM.test(label))) {
    const kind = DIALOG_KINDS.find(([, pattern]) => pattern.test(context))?.[0]
    if (kind) return kind
  }
  if (control.submits && labels.some(label => PUBLISH_ON_SUBMIT.test(label))) return 'publish'
  return null
}

function pagePath(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.hostname}${parsed.pathname}${parsed.hash}`
  } catch {
    return ''
  }
}

export function classifySensitiveAction(
  controls: ControlDescriptor[],
  trigger: ActionTrigger,
): SensitiveActionKind | null {
  for (const control of controls) {
    const kind = classifyControl(control, trigger)
    if (kind) return kind
  }
  return null
}

/** The trigger a key press stands for, or null when it cannot activate anything. */
export function keyActionTrigger(key: string, modifiers: readonly string[] = []): ActionTrigger | null {
  if (!/^(enter|return|numpadenter)$/i.test(key.trim())) return null
  return modifiers.some(modifier => modifier === 'control' || modifier === 'meta') ? 'submit-key' : 'enter'
}

/**
 * Page scripts can write to a site without touching any control, which no event
 * guard can see. `evaluate` is for reading, so such expressions are refused.
 */
export function scriptWritesToSite(expression: string): boolean {
  return /\.\s*submit\s*\(|\[\s*['"`]submit['"`]\s*\]/.test(expression)
    || /\bsendBeacon\b/.test(expression)
    || /\bmethod['"`]?\s*:\s*['"`]\s*(post|put|patch|delete)\b/i.test(expression)
    || /\.\s*open\s*\(\s*['"`]\s*(post|put|patch|delete)\b/i.test(expression)
}
