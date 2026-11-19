import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'

import {
  buildActionExpression,
  buildDomSnapshotExpression,
  buildElementStateExpression,
  buildFindElementExpression,
} from '../dom-scripts.js'

interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

interface StyleLike {
  display?: string
  visibility?: string
  opacity?: string
}

class MockElement {
  nodeType = 1
  tagName: string
  attributesMap = new Map<string, string>()
  children: MockElement[] = []
  parentElement: MockElement | null = null
  ownerDocument: MockDocument | null = null
  innerText = ''
  textContent = ''
  style: StyleLike
  rect: RectLike
  clickedCount = 0
  scrollIntoViewCount = 0
  onScrollIntoView?: (el: MockElement) => void

  constructor(
    tagName: string,
    options: {
      id?: string
      className?: string
      attrs?: Record<string, string>
      text?: string
      rect?: RectLike
      style?: StyleLike
      onScrollIntoView?: (el: MockElement) => void
    } = {},
  ) {
    this.tagName = tagName.toUpperCase()
    if (options.id) this.attributesMap.set('id', options.id)
    if (options.className) this.attributesMap.set('class', options.className)
    if (options.attrs) {
      for (const [k, v] of Object.entries(options.attrs)) {
        this.attributesMap.set(k, v)
      }
    }
    if (options.text) {
      this.innerText = options.text
      this.textContent = options.text
    }
    this.rect = options.rect ? { ...options.rect } : { left: 10, top: 10, width: 100, height: 32 }
    this.style = { display: 'block', visibility: 'visible', opacity: '1', ...options.style }
    this.onScrollIntoView = options.onScrollIntoView
  }

  get id(): string {
    return this.attributesMap.get('id') ?? ''
  }

  get className(): string {
    return this.attributesMap.get('class') ?? ''
  }

  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attributesMap.entries()).map(([name, value]) => ({ name, value }))
  }

  get previousElementSibling(): MockElement | null {
    if (!this.parentElement) return null
    const idx = this.parentElement.children.indexOf(this)
    return idx > 0 ? this.parentElement.children[idx - 1] ?? null : null
  }

  appendChild(child: MockElement): MockElement {
    child.parentElement = this
    child.ownerDocument = this.ownerDocument
    this.children.push(child)
    return child
  }

  getAttribute(name: string): string | null {
    return this.attributesMap.get(name) ?? null
  }

  setAttribute(name: string, value: string): void {
    this.attributesMap.set(name, String(value))
  }

  hasAttribute(name: string): boolean {
    return this.attributesMap.has(name)
  }

  /** 只模拟 :disabled（含 fieldset[disabled] 连带禁用），够判定用 */
  matches(selector: string): boolean {
    if (selector !== ':disabled') return false
    if (this.hasAttribute('disabled')) return true
    for (let p = this.parentElement; p; p = p.parentElement) {
      if (p.tagName.toLowerCase() === 'fieldset' && p.hasAttribute('disabled')) return true
    }
    return false
  }

  contains(other: unknown): boolean {
    if (other === this) return true
    for (const child of this.children) {
      if (child.contains(other)) return true
    }
    return false
  }

  getBoundingClientRect(): RectLike & { right: number; bottom: number } {
    return {
      ...this.rect,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
    }
  }

  lastScrollOptions: Record<string, unknown> | undefined
  scrollIntoView(options?: Record<string, unknown>): void {
    this.scrollIntoViewCount += 1
    this.lastScrollOptions = options
    this.onScrollIntoView?.(this)
  }

  click(): void {
    this.clickedCount += 1
  }

  dispatchEvent(): boolean {
    return true
  }
}

class MockDocument {
  title = 'Mock Page'
  documentElement: MockElement
  body: MockElement
  activeElement: MockElement | null = null
  private allElements: MockElement[] = []
  private xpathMap = new Map<string, MockElement[]>()
  private customHitTest?: (x: number, y: number, doc: MockDocument) => MockElement | null

  constructor(options: { elementFromPoint?: (x: number, y: number, doc: MockDocument) => MockElement | null } = {}) {
    this.documentElement = new MockElement('html')
    this.documentElement.ownerDocument = this
    this.body = new MockElement('body')
    this.body.ownerDocument = this
    this.documentElement.appendChild(this.body)
    this.customHitTest = options.elementFromPoint
  }

  addElement(el: MockElement, parent: MockElement = this.body): MockElement {
    this.registerSubtree(el)
    parent.appendChild(el)
    return el
  }

  private registerSubtree(el: MockElement): void {
    el.ownerDocument = this
    this.allElements.push(el)
    for (const child of el.children) {
      this.registerSubtree(child)
    }
  }

  registerXPath(xpath: string, matches: MockElement[]): void {
    this.xpathMap.set(xpath, matches)
  }

  querySelectorAll(selector: string): MockElement[] {
    const parts = selector.split(',').map((s) => s.trim()).filter(Boolean)
    const out: MockElement[] = []
    for (const el of this.allElements) {
      if (parts.some((part) => matchesSimpleCss(el, part))) {
        out.push(el)
      }
    }
    return out
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  getElementById(id: string): MockElement | null {
    return this.allElements.find((el) => el.id === id) ?? null
  }

  evaluate(xpath: string) {
    const list = this.xpathMap.get(xpath) ?? []
    return {
      snapshotLength: list.length,
      snapshotItem: (i: number) => list[i] ?? null,
    }
  }

  elementFromPoint(x: number, y: number): MockElement | null {
    if (this.customHitTest) return this.customHitTest(x, y, this)
    // Simulate a 1280x800 viewport: out-of-viewport coordinates return null.
    if (x < 0 || y < 0 || x > 1280 || y > 800) return null
    // Return top-most visible element containing (x, y) in reverse DOM order.
    for (let i = this.allElements.length - 1; i >= 0; i -= 1) {
      const el = this.allElements[i]!
      if (el.style.display === 'none' || el.style.visibility === 'hidden') continue
      const r = el.getBoundingClientRect()
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return el
      }
    }
    return null
  }
}

function matchesSimpleCss(el: MockElement, selector: string): boolean {
  // Handle basic selectors used in tests: tag, #id, .class, [attr], [attr="val"], [attr*='val']
  let rest = selector.trim()
  const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/)
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false
    rest = rest.slice(tagMatch[0].length)
  }
  const idMatches = rest.matchAll(/#([a-zA-Z0-9_-]+)/g)
  for (const m of idMatches) {
    if (el.id !== m[1]) return false
  }
  const classMatches = rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)
  for (const m of classMatches) {
    const classes = el.className.split(/\s+/).filter(Boolean)
    if (!classes.includes(m[1]!)) return false
  }
  const attrMatches = rest.matchAll(/\[([^\]=*~^$|]+)(?:(\*)?=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g)
  for (const m of attrMatches) {
    const attrName = m[1]!.trim()
    const op = m[2]
    const expected = m[3] ?? m[4] ?? m[5]
    const actual = el.getAttribute(attrName)
    if (actual == null) return false
    if (expected !== undefined) {
      if (op === '*') {
        if (!actual.includes(expected)) return false
      } else if (actual !== expected) {
        return false
      }
    }
  }
  return tagMatch !== null || rest.length > 0
}

function evalInMockDom<T = any>(doc: MockDocument, expression: string): T {
  const context = {
    document: doc,
    window: { scrollBy: () => {} },
    location: { href: 'https://github.com/org/repo' },
    Node: { ELEMENT_NODE: 1 },
    XPathResult: { ORDERED_NODE_SNAPSHOT_TYPE: 7 },
    getComputedStyle: (el: MockElement) => el.style,
    Event: class MockEvent {
      constructor(public type: string, public init?: unknown) {}
    },
    MouseEvent: class MockMouseEvent {
      constructor(public type: string, public init?: unknown) {}
    },
    KeyboardEvent: class MockKeyboardEvent {
      constructor(public type: string, public init?: unknown) {}
    },
  }
  return vm.runInNewContext(expression, context) as T
}

test('string CSS selector works across find, action, state, and snapshot', () => {
  const doc = new MockDocument()
  const issuesLink = doc.addElement(
    new MockElement('a', {
      attrs: { href: '/org/repo/issues' },
      text: 'Issues',
      rect: { left: 100, top: 40, width: 80, height: 24 },
    }),
  )

  const findRes = evalInMockDom(doc, buildFindElementExpression("a[href*='issues']"))
  assert.equal(findRes.element?.tagName, 'a')
  assert.equal(findRes.element?.text, 'Issues')
  assert.equal(findRes.matchCount, 1)
  assert.equal(findRes.matchedIndex, 0)
  assert.equal(findRes.warnings.length, 0)

  const stateRes = evalInMockDom(doc, buildElementStateExpression("a[href*='issues']"))
  assert.equal(stateRes.text, 'Issues')

  const snapRes = evalInMockDom(doc, buildDomSnapshotExpression("a[href*='issues']", 10))
  assert.equal(snapRes.elements.length, 1)
  assert.equal(snapRes.elements[0].text, 'Issues')

  const clickRes = evalInMockDom(
    doc,
    buildActionExpression({ type: 'click', selector: "a[href*='issues']" }),
  )
  assert.equal(clickRes.ok, true)
  assert.equal(clickRes.matchCount, 1)
  assert.equal(clickRes.matchedIndex, 0)
  assert.equal(issuesLink.clickedCount, 1)
})

test('string XPath selector starting with / or ( works in find and click', () => {
  const doc = new MockDocument()
  const btn = doc.addElement(new MockElement('button', { text: 'Submit', rect: { left: 20, top: 20, width: 90, height: 30 } }))
  doc.registerXPath("//button[text()='Submit']", [btn])

  const findRes = evalInMockDom(doc, buildFindElementExpression("//button[text()='Submit']"))
  assert.equal(findRes.element?.text, 'Submit')
  assert.equal(findRes.matchCount, 1)

  const clickRes = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: "//button[text()='Submit']" }))
  assert.equal(clickRes.ok, true)
  assert.equal(btn.clickedCount, 1)
})

test('multi-match returns matchCount, matchedIndex, and broad-selector warning', () => {
  const doc = new MockDocument()
  const first = doc.addElement(new MockElement('a', { attrs: { href: '/1' }, text: 'First', rect: { left: 10, top: 10, width: 60, height: 24 } }))
  const second = doc.addElement(new MockElement('a', { attrs: { href: '/2' }, text: 'Second', rect: { left: 10, top: 50, width: 60, height: 24 } }))
  doc.addElement(new MockElement('a', { attrs: { href: '/3' }, text: 'Third', rect: { left: 10, top: 90, width: 60, height: 24 } }))

  const findRes = evalInMockDom(doc, buildFindElementExpression({ css: 'a' }))
  assert.equal(findRes.matchCount, 3)
  assert.equal(findRes.matchedIndex, 0)
  assert.equal(findRes.element?.text, 'First')
  assert.equal(findRes.warnings.length, 1)
  assert.match(findRes.warnings[0], /3 elements/)
  assert.match(findRes.warnings[0], /index 0/)
  assert.match(findRes.warnings[0], /too broad/i)

  const clickDefault = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: { css: 'a' } }))
  assert.equal(clickDefault.ok, true)
  assert.equal(clickDefault.matchCount, 3)
  assert.equal(clickDefault.matchedIndex, 0)
  assert.equal(first.clickedCount, 1)
  assert.equal(clickDefault.warnings.length, 1)
  assert.match(clickDefault.warnings[0], /3 elements/)

  const clickIndex1 = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: { css: 'a', index: 1 } }))
  assert.equal(clickIndex1.ok, true)
  assert.equal(clickIndex1.matchCount, 3)
  assert.equal(clickIndex1.matchedIndex, 1)
  assert.equal(second.clickedCount, 1)
  assert.equal(clickIndex1.warnings.length, 1)
  assert.match(clickIndex1.warnings[0], /index 1/)
})

test('click rejects 1x1, display:none, visibility:hidden, and opacity:0 elements with element_not_clickable', () => {
  const doc = new MockDocument()
  const skip = doc.addElement(
    new MockElement('a', {
      id: 'skip',
      attrs: { href: '#main' },
      text: 'Skip to content',
      rect: { left: 0, top: 0, width: 1, height: 1 },
    }),
  )
  const hiddenDisplay = doc.addElement(
    new MockElement('button', { id: 'disp', style: { display: 'none' }, rect: { left: 10, top: 10, width: 80, height: 30 } }),
  )
  const hiddenVis = doc.addElement(
    new MockElement('button', { id: 'vis', style: { visibility: 'hidden' }, rect: { left: 10, top: 50, width: 80, height: 30 } }),
  )
  const hiddenOpacity = doc.addElement(
    new MockElement('button', { id: 'op', style: { opacity: '0' }, rect: { left: 10, top: 90, width: 80, height: 30 } }),
  )

  const res1x1 = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#skip' }))
  assert.equal(res1x1.ok, false)
  assert.equal(res1x1.failure.code, 'element_not_clickable')
  assert.match(res1x1.failure.message, /size 1x1/)
  assert.equal(skip.clickedCount, 0)

  const resDisp = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#disp' }))
  assert.equal(resDisp.ok, false)
  assert.equal(resDisp.failure.code, 'element_not_clickable')
  assert.match(resDisp.failure.message, /display:none/)
  assert.equal(hiddenDisplay.clickedCount, 0)

  const resVis = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#vis' }))
  assert.equal(resVis.ok, false)
  assert.equal(resVis.failure.code, 'element_not_clickable')
  assert.match(resVis.failure.message, /visibility:hidden/)
  assert.equal(hiddenVis.clickedCount, 0)

  const resOp = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#op' }))
  assert.equal(resOp.ok, false)
  assert.equal(resOp.failure.code, 'element_not_clickable')
  assert.match(resOp.failure.message, /opacity:0/)
  assert.equal(hiddenOpacity.clickedCount, 0)
})

test('click rejects element covered by overlay and reports covering element description', () => {
  const doc = new MockDocument()
  const targetBtn = doc.addElement(
    new MockElement('button', {
      id: 'save-btn',
      text: 'Save',
      rect: { left: 200, top: 200, width: 100, height: 40 },
    }),
  )
  // Overlay added later sits above targetBtn at (250, 220).
  doc.addElement(
    new MockElement('div', {
      className: 'modal-overlay',
      rect: { left: 0, top: 0, width: 1280, height: 800 },
    }),
  )

  const res = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#save-btn' }))
  assert.equal(res.ok, false)
  assert.equal(res.failure.code, 'element_not_clickable')
  assert.match(res.failure.message, /covered by <div\.modal-overlay>/)
  assert.equal(targetBtn.clickedCount, 0)
})

test('click succeeds when elementFromPoint hits a descendant inside target button', () => {
  const doc = new MockDocument()
  const btn = doc.addElement(
    new MockElement('button', {
      id: 'ok-btn',
      rect: { left: 100, top: 100, width: 120, height: 40 },
    }),
  )
  const labelSpan = new MockElement('span', {
    text: 'OK',
    rect: { left: 140, top: 110, width: 40, height: 20 },
  })
  doc.addElement(labelSpan, btn)

  const res = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#ok-btn' }))
  assert.equal(res.ok, true)
  assert.equal(btn.clickedCount, 1)
})

test('action.allowHidden=true bypasses size, visibility, and overlay clickability checks', () => {
  const doc = new MockDocument()
  const skip = doc.addElement(
    new MockElement('a', {
      id: 'skip',
      attrs: { href: '#main' },
      text: 'Skip to content',
      rect: { left: 0, top: 0, width: 1, height: 1 },
    }),
  )
  const coveredBtn = doc.addElement(
    new MockElement('button', {
      id: 'covered',
      text: 'Covered',
      rect: { left: 100, top: 100, width: 100, height: 40 },
    }),
  )
  doc.addElement(
    new MockElement('div', {
      className: 'modal-overlay',
      rect: { left: 0, top: 0, width: 1280, height: 800 },
    }),
  )

  const res1 = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#skip' as never, allowHidden: true }))
  assert.equal(res1.ok, true)
  assert.equal(skip.clickedCount, 1)

  const res2 = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#covered' as never, allowHidden: true }))
  assert.equal(res2.ok, true)
  assert.equal(coveredBtn.clickedCount, 1)
})

test('offscreen element scrolls into view before elementFromPoint check and succeeds', () => {
  const doc = new MockDocument()
  const footerBtn = doc.addElement(
    new MockElement('button', {
      id: 'footer-btn',
      text: 'Load more',
      rect: { left: 100, top: 2200, width: 120, height: 36 },
      onScrollIntoView: (el) => {
        el.rect.top = 382
      },
    }),
  )

  const res = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#footer-btn' }))
  assert.equal(res.ok, true)
  assert.equal(footerBtn.scrollIntoViewCount, 1)
  assert.equal(footerBtn.clickedCount, 1)
})

test('element_not_found message includes normalized selector (and out-of-range index details)', () => {
  const doc = new MockDocument()
  doc.addElement(new MockElement('a', { attrs: { href: '/only' }, text: 'Only', rect: { left: 10, top: 10, width: 60, height: 24 } }))

  const missing = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: "a[href*='issues']" }))
  assert.equal(missing.ok, false)
  assert.equal(missing.failure.code, 'element_not_found')
  assert.equal(missing.matchCount, 0)
  assert.equal(missing.matchedIndex, 0)
  assert.match(missing.failure.message, /a\[href\*='issues'\]/)

  const outOfRange = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: { css: 'a', index: 5 } }))
  assert.equal(outOfRange.ok, false)
  assert.equal(outOfRange.failure.code, 'element_not_found')
  assert.equal(outOfRange.matchCount, 1)
  assert.equal(outOfRange.matchedIndex, 0)
  assert.match(outOfRange.failure.message, /matched 1 element\(s\), but index 5 is out of range/)
  assert.match(outOfRange.failure.message, /"css":"a"/)
})

test('click hit-test scrolls instantly so smooth-scroll pages are not misjudged as outside viewport', () => {
  const doc = new MockDocument()
  const far = doc.addElement(
    new MockElement('button', {
      attrs: { id: 'far-btn' },
      text: 'Far',
      rect: { left: 20, top: 6000, width: 60, height: 24 },
      // 平滑滚动站点（如 GitHub html{scroll-behavior:smooth}）：只有 behavior:'instant' 才会同步移动
      onScrollIntoView: (el) => {
        if ((el as MockElement).lastScrollOptions?.behavior === 'instant') el.rect.top = 382
      },
    }),
  )
  const res = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#far-btn' }))
  assert.equal(res.ok, true, JSON.stringify(res.failure))
  assert.equal(far.clickedCount, 1)
})

test('click rejects disabled controls, including ones disabled by a fieldset', () => {
  const doc = new MockDocument()
  const btn = doc.addElement(new MockElement('button', { attrs: { id: 'dis', disabled: '' }, text: 'Save', rect: { left: 10, top: 10, width: 80, height: 30 } }))
  const fs = doc.addElement(new MockElement('fieldset', { attrs: { disabled: '' }, rect: { left: 0, top: 100, width: 300, height: 100 } }))
  const inner = doc.addElement(new MockElement('button', { attrs: { id: 'inner' }, text: 'Go', rect: { left: 10, top: 120, width: 80, height: 30 } }), fs)
  for (const [sel, el] of [['#dis', btn], ['#inner', inner]] as const) {
    const res = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: sel }))
    assert.equal(res.ok, false, sel + ' ' + JSON.stringify({ el: res.element?.tagName, w: res.warnings, f: res.failure }))
    assert.equal(res.failure.code, 'element_not_clickable')
    assert.match(res.failure.message, /disabled/)
    assert.equal(el.clickedCount, 0)
  }
})

test('click rejects a control inside an opacity:0 ancestor', () => {
  const doc = new MockDocument()
  const wrap = doc.addElement(new MockElement('div', { attrs: { id: 'wrap' }, style: { opacity: '0' }, rect: { left: 0, top: 0, width: 300, height: 100 } }))
  const btn = doc.addElement(new MockElement('button', { attrs: { id: 'ghost' }, text: 'Ghost', rect: { left: 10, top: 10, width: 80, height: 30 } }), wrap)
  const res = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '#ghost' }))
  assert.equal(res.ok, false)
  assert.match(res.failure.message, /opacity:0 on ancestor <div#wrap>/)
  assert.equal(btn.clickedCount, 0)
})

test('fractional or negative index is rejected instead of rounding to another element', () => {
  const doc = new MockDocument()
  const a = doc.addElement(new MockElement('button', { attrs: { class: 'row' }, text: 'A', rect: { left: 10, top: 10, width: 80, height: 30 } }))
  doc.addElement(new MockElement('button', { attrs: { class: 'row' }, text: 'B', rect: { left: 10, top: 50, width: 80, height: 30 } }))
  for (const index of [0.9, -1]) {
    const res = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: { css: '.row', index } }))
    assert.equal(res.ok, false)
    assert.equal(res.failure.code, 'element_not_found')
    assert.match(res.failure.message, /non-negative integer/)
  }
  assert.equal(a.clickedCount, 0)
})

test('action receipt reports the element actually clicked even if the click removes it', () => {
  const doc = new MockDocument()
  const first = doc.addElement(new MockElement('button', { attrs: { class: 'del' }, text: 'Row 1', rect: { left: 10, top: 10, width: 80, height: 30 } }))
  doc.addElement(new MockElement('button', { attrs: { class: 'del' }, text: 'Row 2', rect: { left: 10, top: 50, width: 80, height: 30 } }))
  first.click = function (this: MockElement) {
    this.clickedCount += 1
    // 模拟「点删除，这一行从 DOM 消失」
    const parent = this.parentElement
    if (parent) parent.children.splice(parent.children.indexOf(this), 1)
    const all = (doc as unknown as { allElements: MockElement[] }).allElements
    all.splice(all.indexOf(this), 1)
    this.parentElement = null
  }
  const res = evalInMockDom(doc, buildActionExpression({ type: 'click', selector: '.del' }))
  assert.equal(res.ok, true)
  assert.equal(res.element.text, 'Row 1')
  assert.equal(res.matchCount, 2)
})
