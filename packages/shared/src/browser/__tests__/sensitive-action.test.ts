import { describe, expect, test } from 'bun:test'
import {
  classifySensitiveAction, keyActionTrigger, scriptWritesToSite,
  type ActionTrigger, type ControlDescriptor, type SensitiveActionKind,
} from '../sensitive-action'

function control(label: string, overrides: Partial<ControlDescriptor> = {}): ControlDescriptor {
  return {
    tag: 'button', role: '', type: 'button', labels: label ? [label] : [], linkUrl: '',
    pageUrl: 'https://example.com/editor', submits: false, search: false,
    credentialForm: false, context: '', multiline: false, ...overrides,
  }
}

function kindOf(label: string, overrides?: Partial<ControlDescriptor>, trigger: ActionTrigger = 'click') {
  return classifySensitiveAction([control(label, overrides)], trigger)
}

describe('actions that wait for the user', () => {
  const cases: Array<[SensitiveActionKind, string[]]> = [
    ['publish', ['发布', '立即发布', '发布文章', '确定并发布', '群发', '发送', '发表评论', '提交审核', '🚀 发布', '发 布', 'Publish', 'Post', 'Post now', 'Send message', 'Confirm and publish', 'Tweet']],
    ['payment', ['支付', '立即支付', '确认支付 ¥12.00', '提交订单', '去结算', '立即购买', '充值', '打赏', 'Pay now', 'Pay $12.00', 'Place your order', 'Checkout', 'Confirm purchase']],
    ['account', ['修改密码', '更换手机号', '绑定邮箱', '注销账号', '退出登录', '保存个人资料', '同意并授权', 'Change password', 'Delete my account', 'Log out', 'Save profile', 'Authorize']],
    ['login', ['登录', '登 录', '立即登录', '微信登录', '登录/注册', '获取验证码', '重新发送验证码', '点击按钮进行验证', 'Sign in', 'Log in', 'Continue with Google', 'Send code', "I'm not a robot"]],
  ]
  for (const [kind, labels] of cases) {
    test(kind, () => {
      expect(labels.map(label => [label, kindOf(label)])).toEqual(labels.map(label => [label, kind]))
    })
  }

  test('any of the texts of a control counts, not only the first', () => {
    expect(classifySensitiveAction([control('', { labels: ['icon', '发布'] })], 'click')).toBe('publish')
  })

  test('a generic button takes its meaning from its dialog, form or settings page', () => {
    expect(kindOf('确定')).toBeNull()
    expect(kindOf('确定', { context: '确认发布这篇文章？发布后不可撤回' })).toBe('publish')
    expect(kindOf('Confirm', { context: 'Your card will be charged $20' })).toBe('payment')
    expect(kindOf('保存')).toBeNull()
    expect(kindOf('保存', { pageUrl: 'https://example.com/settings/profile' })).toBe('account')
    expect(kindOf('保存', { pageUrl: 'https://example.com/#/account/base' })).toBe('account')
    expect(kindOf('下一步')).toBeNull()
    expect(kindOf('下一步', { submits: true, credentialForm: true })).toBe('login')
    expect(kindOf('回复')).toBeNull()
    expect(kindOf('回复', { submits: true })).toBe('publish')
  })

  test('signing out waits even when it is a plain link', () => {
    expect(kindOf('退出登录', { tag: 'a', linkUrl: 'https://example.com/logout' })).toBe('account')
  })

  test('dragging a verification slider waits, dragging anything else does not', () => {
    expect(kindOf('', { tag: 'div', context: '向右滑动完成验证' }, 'drag')).toBe('login')
    expect(kindOf('', { tag: 'div', context: '请按住滑块，拖动到最右边' }, 'drag')).toBe('login')
    expect(kindOf('发布', {}, 'drag')).toBeNull()
  })
})

describe('ordinary page use keeps running', () => {
  test('links to another page pass, whatever they are called', () => {
    for (const label of ['发布文章', '登录', '立即购买', 'Sign in', 'Post']) {
      expect([label, kindOf(label, { tag: 'a', linkUrl: 'https://example.com/next' })]).toEqual([label, null])
    }
  })

  test('labels that only mention these words pass', () => {
    const labels = [
      '发布时间', '支付方式', '充值记录', '购买须知', '发布管理', '登录失败', '密码', '忘记密码', '验证码',
      '如何发布一篇文章并获得推荐', '加入购物车', '收藏', '点赞', '搜索', '下一页', '展开全文', '关闭', '预览', '保存草稿',
      'Posts', 'Blog posts', 'Payment methods', 'How to publish a book on your own', 'Next', 'Share', 'Save draft', 'Preview',
    ]
    expect(labels.map(label => [label, kindOf(label)])).toEqual(labels.map(label => [label, null]))
  })

  test('tabs, toggles and choices pass', () => {
    expect(kindOf('登录', { role: 'tab' })).toBeNull()
    expect(kindOf('支付宝支付', { tag: 'input', type: 'radio' })).toBeNull()
    expect(kindOf('发布', { tag: 'option' })).toBeNull()
  })

  test('searching passes', () => {
    expect(kindOf('提交', { submits: true, search: true })).toBeNull()
  })
})

describe('key presses', () => {
  test('Enter in an editor is a line break unless the editor is a chat box', () => {
    expect(kindOf('发布', { multiline: true }, 'enter')).toBeNull()
    expect(kindOf('发送', { multiline: true }, 'enter')).toBe('publish')
    expect(kindOf('发布', { multiline: true }, 'submit-key')).toBe('publish')
  })

  test('only Enter and the space bar can activate something', () => {
    expect(keyActionTrigger('Space')).toBe('click')
    expect(keyActionTrigger(' ')).toBe('click')
    expect(keyActionTrigger('Enter')).toBe('enter')
    expect(keyActionTrigger('Return', ['meta'])).toBe('submit-key')
    expect(keyActionTrigger('Enter', ['control'])).toBe('submit-key')
    expect(keyActionTrigger('a', ['control'])).toBeNull()
  })
})

test('scripts that write to a site are told apart from scripts that read it', () => {
  for (const expression of [
    'document.forms[0].submit()', "document.forms[0]['submit']()", "fetch('/api/post', { method: 'POST' })",
    "fetch('/x', {'method': \"put\"})", "navigator.sendBeacon('/x', data)", "x.open('POST', '/api')",
  ]) expect([expression, scriptWritesToSite(expression)]).toEqual([expression, true])
  for (const expression of [
    'document.title', "document.querySelector('[type=submit]').textContent", "fetch('/api/list').then(r => r.json())",
    "document.querySelector('button.submit').disabled", "window.open('/posts')",
  ]) expect([expression, scriptWritesToSite(expression)]).toEqual([expression, false])
})
