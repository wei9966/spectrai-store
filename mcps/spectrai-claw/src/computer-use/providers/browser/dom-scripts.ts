import type { BrowserAction, BrowserActionVerification, BrowserSelector } from './types.js'

export function buildDomSnapshotExpression(selector: BrowserSelector | string | undefined, maxElements: number): string {
  return wrapBrowserExpression('snapshot', { selector, maxElements })
}

export function buildFindElementExpression(selector: BrowserSelector | string): string {
  return wrapBrowserExpression('find', { selector, maxElements: 1 })
}

export function buildActionExpression(action: BrowserAction): string {
  return wrapBrowserExpression('action', { action })
}

export function buildElementStateExpression(selector?: BrowserSelector | string, verification?: BrowserActionVerification): string {
  return wrapBrowserExpression('state', { selector, verification })
}

function wrapBrowserExpression(task: 'snapshot' | 'find' | 'action' | 'state', payload: Record<string, unknown>): string {
  return `(() => {
    const __spectraiTask = ${JSON.stringify(task)};
    const __spectraiPayload = ${JSON.stringify(payload)};

    const SPECTRAI_ID_ATTR = 'data-spectrai-cuid';
    const DEFAULT_SELECTOR = 'a, button, input, select, textarea, option, summary, details, [role], [aria-label], [data-testid], [onclick], [contenteditable="true"], [tabindex]';
    const warnings = [];

    function normalizeText(value) {
      return String(value ?? '').replace(/\\s+/g, ' ').trim();
    }

    function lower(value) {
      return normalizeText(value).toLowerCase();
    }

    function inferRole(el) {
      const explicit = el.getAttribute('role');
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'a' && el.hasAttribute('href')) return 'link';
      if (tag === 'button') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        if (['button', 'submit', 'reset'].includes(type)) return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'search') return 'searchbox';
        return 'textbox';
      }
      if (tag === 'option') return 'option';
      if (tag === 'summary') return 'button';
      if (el.isContentEditable) return 'textbox';
      return 'generic';
    }

    function cssEscape(value) {
      if (typeof CSS !== 'undefined' && CSS.escape) return CSS.escape(value);
      return String(value).replace(/[^a-zA-Z0-9_-]/g, (char) => '\\\\' + char);
    }

    function cssPath(el) {
      const parts = [];
      let current = el;
      while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
        const tag = current.tagName.toLowerCase();
        if (current.id) {
          parts.unshift(tag + '#' + cssEscape(current.id));
          break;
        }
        let index = 1;
        let sib = current.previousElementSibling;
        while (sib) {
          if (sib.tagName === current.tagName) index += 1;
          sib = sib.previousElementSibling;
        }
        parts.unshift(tag + ':nth-of-type(' + index + ')');
        current = current.parentElement;
      }
      return parts.length > 0 ? parts.join(' > ') : '';
    }

    function xpathFor(el) {
      if (!el || el.nodeType !== Node.ELEMENT_NODE) return '';
      if (el.id) return '//*[@id="' + el.id.replace(/"/g, '\\\"') + '"]';
      const parts = [];
      let current = el;
      while (current && current.nodeType === Node.ELEMENT_NODE) {
        let index = 1;
        let sib = current.previousElementSibling;
        while (sib) {
          if (sib.tagName === current.tagName) index += 1;
          sib = sib.previousElementSibling;
        }
        parts.unshift(current.tagName.toLowerCase() + '[' + index + ']');
        current = current.parentElement;
      }
      return '/' + parts.join('/');
    }

    function ensureSpectraiId(el) {
      let id = el.getAttribute(SPECTRAI_ID_ATTR);
      if (!id) {
        const hash = Math.random().toString(36).slice(2, 10);
        id = 'browser_' + Date.now().toString(36) + '_' + hash;
        el.setAttribute(SPECTRAI_ID_ATTR, id);
      }
      return id;
    }

    function isVisible(el) {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0;
    }

    function isEnabled(el) {
      return !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    }

    function isEditable(el) {
      const tag = el.tagName.toLowerCase();
      return el.isContentEditable || tag === 'textarea' || tag === 'select' || (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file'].includes((el.type || '').toLowerCase()));
    }

    function labelFor(el) {
      const aria = el.getAttribute('aria-label');
      if (aria) return normalizeText(aria);
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const text = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
        if (normalizeText(text)) return normalizeText(text);
      }
      if (el.labels && el.labels.length) {
        const text = Array.from(el.labels).map((label) => label.innerText).join(' ');
        if (normalizeText(text)) return normalizeText(text);
      }
      if (el.alt) return normalizeText(el.alt);
      if (el.title) return normalizeText(el.title);
      if (el.value && ['button', 'submit', 'reset'].includes((el.type || '').toLowerCase())) return normalizeText(el.value);
      return normalizeText(el.innerText || el.textContent || el.value || '');
    }

    function attrsFor(el) {
      const attrs = {};
      for (const attr of Array.from(el.attributes || [])) {
        if (['id', 'class', 'name', 'type', 'href', 'title', 'aria-label', 'role', 'data-testid', SPECTRAI_ID_ATTR].includes(attr.name) || attr.name.startsWith('data-')) {
          attrs[attr.name] = String(attr.value).slice(0, 300);
        }
      }
      return attrs;
    }

    function serialize(el, framePath) {
      const rect = el.getBoundingClientRect();
      const role = inferRole(el);
      const tagName = el.tagName.toLowerCase();
      const label = labelFor(el).slice(0, 300);
      const id = ensureSpectraiId(el);
      const text = normalizeText(el.innerText || el.textContent || '').slice(0, 1000);
      const value = 'value' in el ? String(el.value ?? '') : undefined;
      const clickable = ['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option'].includes(role) || tagName === 'a' || tagName === 'button' || typeof el.onclick === 'function';
      const editable = isEditable(el);
      const checked = 'checked' in el ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true' ? true : el.getAttribute('aria-checked') === 'false' ? false : undefined;
      const selected = 'selected' in el ? Boolean(el.selected) : el.getAttribute('aria-selected') === 'true' ? true : el.getAttribute('aria-selected') === 'false' ? false : undefined;
      const focused = el === document.activeElement;
      return {
        id,
        provider: 'browser',
        role,
        label,
        text,
        value,
        tagName,
        attributes: attrsFor(el),
        bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        actionable: clickable || editable,
        enabled: isEnabled(el),
        visible: isVisible(el),
        checked,
        selected,
        focused,
        metadata: {
          targetId: '',
          framePath,
          cssPath: cssPath(el),
          xpath: xpathFor(el),
          selector: { elementId: id },
          spectraiId: id,
          tagName,
          inputType: el.getAttribute('type') || undefined,
          editable,
          clickable,
          source: 'dom',
        },
      };
    }

    function resolveDocument(selector, suppressWarnings) {
      const normalized = normalizeInlineSelector(selector || {});
      const framePath = Array.isArray(normalized?.framePath) ? normalized.framePath : [];
      let doc = document;
      const resolvedPath = [];
      for (const entry of framePath) {
        let frame;
        if (/^\\d+$/.test(String(entry))) {
          frame = doc.querySelectorAll('iframe, frame')[Number(entry)];
        } else {
          frame = doc.querySelector(String(entry));
        }
        if (!frame) {
          if (!suppressWarnings) warnings.push('frame_not_found:' + entry);
          return { doc, framePath: resolvedPath, complete: false };
        }
        resolvedPath.push(String(entry));
        try {
          doc = frame.contentDocument;
          if (!doc) throw new Error('frame has no contentDocument');
        } catch (error) {
          if (!suppressWarnings) warnings.push('cross_origin_frame:' + entry);
          return { doc, framePath: resolvedPath, complete: false, crossOrigin: true };
        }
      }
      return { doc, framePath: resolvedPath, complete: true };
    }

    function byXPath(doc, xpath) {
      const result = doc.evaluate(xpath, doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const out = [];
      for (let i = 0; i < result.snapshotLength; i += 1) {
        const node = result.snapshotItem(i);
        if (node && node.nodeType === Node.ELEMENT_NODE) out.push(node);
      }
      return out;
    }

    function roughlyMatchesBounds(el, expected) {
      if (!expected) return true;
      const rect = el.getBoundingClientRect();
      const tolerance = 3;
      if (expected.x != null && Math.abs(rect.left - expected.x) > tolerance) return false;
      if (expected.y != null && Math.abs(rect.top - expected.y) > tolerance) return false;
      if (expected.width != null && Math.abs(rect.width - expected.width) > tolerance) return false;
      if (expected.height != null && Math.abs(rect.height - expected.height) > tolerance) return false;
      return true;
    }

    function nonEmptyString(value) {
      return typeof value === 'string' && value.trim().length > 0;
    }

    function hasResolvedLocatorFields(selector) {
      if (!selector || typeof selector !== 'object') return false;
      return Boolean(
        nonEmptyString(selector.css) ||
          nonEmptyString(selector.xpath) ||
          nonEmptyString(selector.text) ||
          nonEmptyString(selector.role) ||
          nonEmptyString(selector.ariaLabel) ||
          nonEmptyString(selector['aria-label']) ||
          nonEmptyString(selector.testId) ||
          nonEmptyString(selector.elementId) ||
          nonEmptyString(selector.spectraiId) ||
          (selector.bounds && typeof selector.bounds === 'object')
      );
    }

    function hasSpecificLocatorIntent(selector) {
      if (!selector || typeof selector !== 'object') return false;
      if (hasResolvedLocatorFields(selector)) return true;
      // Key present but empty/whitespace = specific-but-unresolved (find/action must not DEFAULT).
      const locatorKeys = ['css', 'xpath', 'text', 'role', 'ariaLabel', 'aria-label', 'testId', 'elementId', 'spectraiId', 'bounds'];
      for (const key of locatorKeys) {
        if (Object.prototype.hasOwnProperty.call(selector, key)) return true;
      }
      const kind = selector.kind ?? selector.type;
      if (typeof kind === 'string' && kind.trim()) return true;
      if (selector.value != null && String(selector.value).trim().length > 0) return true;
      return false;
    }

    // Defensive normalize: Agent may pass a string selector or {type,value}/{kind,value} if tools missed it.
    function normalizeInlineSelector(input) {
      if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) return {};
        // CSS selectors never start with '/' or '('; treat those as XPath and everything else as CSS.
        return trimmed.startsWith('/') || trimmed.startsWith('(')
          ? { xpath: trimmed }
          : { css: trimmed };
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
      const raw = Object.assign({}, input);
      if (raw['aria-label'] != null && raw.ariaLabel == null) raw.ariaLabel = raw['aria-label'];
      const kindRaw = raw.kind ?? raw.type;
      const kind = typeof kindRaw === 'string' ? kindRaw.trim() : '';
      const text = raw.value == null ? '' : typeof raw.value === 'string' ? raw.value : String(raw.value);
      if (kind && text) {
        if (kind === 'css' && raw.css == null) raw.css = text;
        else if (kind === 'xpath' && raw.xpath == null) raw.xpath = text;
        else if (kind === 'text' && raw.text == null) raw.text = text;
        else if (kind === 'role' && raw.role == null) raw.role = text;
        else if ((kind === 'aria-label' || kind === 'ariaLabel') && raw.ariaLabel == null) raw.ariaLabel = text;
        else if (kind === 'testId' && raw.testId == null) raw.testId = text;
        else if (kind === 'elementId' && raw.elementId == null) raw.elementId = text;
        else if (kind === 'bounds' && raw.bounds == null && raw.value && typeof raw.value === 'object') raw.bounds = raw.value;
        raw.kind = kind === 'ariaLabel' ? 'aria-label' : kind;
      }
      return raw;
    }

    function candidateElements(selector, suppressWarnings) {
      selector = normalizeInlineSelector(selector || {});
      const resolved = resolveDocument(selector, suppressWarnings);
      const doc = resolved.doc;
      let candidates = [];
      try {
        if (nonEmptyString(selector?.elementId) || nonEmptyString(selector?.spectraiId)) {
          const id = nonEmptyString(selector.elementId) ? selector.elementId : selector.spectraiId;
          candidates = Array.from(doc.querySelectorAll('[' + SPECTRAI_ID_ATTR + '="' + cssEscape(id) + '"]'));
        } else if (nonEmptyString(selector?.css)) {
          candidates = Array.from(doc.querySelectorAll(selector.css.trim()));
        } else if (nonEmptyString(selector?.xpath)) {
          candidates = byXPath(doc, selector.xpath.trim());
        } else if (hasSpecificLocatorIntent(selector) && !hasResolvedLocatorFields(selector)) {
          // Specific intent but no usable locator field → empty, never DEFAULT_SELECTOR fake hit.
          candidates = [];
          if (!suppressWarnings) warnings.push('unresolved_locator_intent');
        } else if (__spectraiTask !== 'snapshot' && !hasResolvedLocatorFields(selector)) {
          // find/action/state: {} / blank locator must not DEFAULT to first link.
          candidates = [];
          if (!suppressWarnings) warnings.push('empty_selector');
        } else if (selector?.text || selector?.role || selector?.ariaLabel || selector?.testId || selector?.bounds) {
          candidates = Array.from(doc.querySelectorAll(DEFAULT_SELECTOR));
          candidates = candidates.concat(Array.from(doc.body?.querySelectorAll('*') || []));
        } else {
          // snapshot listing: {} / {visible} / urlIncludes/titleIncludes/framePath/index.
          candidates = Array.from(doc.querySelectorAll(DEFAULT_SELECTOR));
        }
      } catch (error) {
        if (!suppressWarnings) warnings.push('selector_error:' + error.message);
        candidates = [];
      }

      const seen = new Set();
      candidates = candidates.filter((el) => {
        if (!el || seen.has(el)) return false;
        seen.add(el);
        if (selector?.visible === true && !isVisible(el)) return false;
        if (selector?.visible === false && isVisible(el)) return false;
        if (selector?.text && !lower(labelFor(el) + ' ' + (el.innerText || el.textContent || el.value || '')).includes(lower(selector.text))) return false;
        if (selector?.role && lower(inferRole(el)) !== lower(selector.role)) return false;
        if (selector?.ariaLabel && !lower(el.getAttribute('aria-label') || '').includes(lower(selector.ariaLabel))) return false;
        if (selector?.testId) {
          const attr = selector.testIdAttribute || 'data-testid';
          if (String(el.getAttribute(attr) || '') !== String(selector.testId)) return false;
        }
        if (!roughlyMatchesBounds(el, selector?.bounds)) return false;
        return true;
      });

      return { elements: candidates, framePath: resolved.framePath, warnings };
    }

    function findMatch(selector, suppressWarnings) {
      const normalized = normalizeInlineSelector(selector || {});
      const { elements, framePath } = candidateElements(normalized, suppressWarnings);
      const matchCount = elements.length;
      const rawIndex = normalized?.index == null ? 0 : Number(normalized.index);
      // 小数 / 负数 index 不再向下取整去点别的元素，直接视为无效
      const invalidIndex = !Number.isInteger(rawIndex) || rawIndex < 0;
      const requestedIndex = invalidIndex ? 0 : rawIndex;
      const el = invalidIndex ? null : elements[requestedIndex] || null;
      const matchedIndex = el ? requestedIndex : 0;
      return {
        normalized,
        elements,
        matchCount,
        matchedIndex,
        requestedIndex,
        invalidIndex,
        rawIndex,
        el,
        element: el ? serialize(el, framePath) : null,
      };
    }

    function multiMatchWarning(matchCount, matchedIndex, verb) {
      return (
        'Selector matched ' +
        matchCount +
        ' elements; ' +
        verb +
        ' index ' +
        matchedIndex +
        ' (0-based). The selector may be too broad — consider adding selector.index or a more specific selector.'
      );
    }

    function findElement(selector) {
      return findMatch(selector, true).element;
    }

    function snapshot(selector, maxElements) {
      const normalized = selector != null ? normalizeInlineSelector(selector) : {};
      const baseSelector = Object.keys(normalized).length > 0 ? normalized : { visible: true };
      const { elements, framePath } = candidateElements(baseSelector);
      return {
        url: location.href,
        title: document.title,
        timestamp: new Date().toISOString(),
        elements: elements.slice(0, Math.max(1, maxElements || 200)).map((el) => serialize(el, framePath)),
        frames: Array.from(document.querySelectorAll('iframe, frame')).map((frame, index) => {
          let accessible = false;
          let url = frame.src || '';
          let title = frame.title || '';
          let reason;
          try {
            accessible = Boolean(frame.contentDocument);
            url = frame.contentWindow?.location?.href || url;
            title = frame.contentDocument?.title || title;
          } catch {
            reason = 'cross_origin';
          }
          return { path: [String(index)], url, title, accessible, reason };
        }),
        warnings,
      };
    }

    function mutationHash() {
      const text = normalizeText(document.body?.innerText || '').slice(0, 4000);
      let hash = 0;
      for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
      return String(hash);
    }

    function state(selector) {
      const normalized = selector != null ? normalizeInlineSelector(selector) : undefined;
      const element = normalized && Object.keys(normalized).length > 0 ? findElement(normalized) : null;
      return {
        url: location.href,
        title: document.title,
        text: element?.text ?? normalizeText(document.body?.innerText || '').slice(0, 2000),
        value: element?.value,
        checked: element?.checked,
        selected: element?.selected,
        focused: element?.focused ?? Boolean(document.activeElement),
        enabled: element?.enabled ?? true,
        visible: element?.visible ?? true,
        mutationHash: mutationHash(),
      };
    }

    function setNativeValue(el, value) {
      const proto = Object.getPrototypeOf(el);
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : undefined;
      if (descriptor?.set) descriptor.set.call(el, value);
      else el.value = value;
    }

    function dispatchInputEvents(el) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function keyEventName(key) {
      if (!key) return '';
      const aliases = { Enter: 'Enter', Return: 'Enter', Esc: 'Escape', Escape: 'Escape', Space: ' ', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete' };
      return aliases[key] || key;
    }

    function describeElement(node) {
      if (!node || !node.tagName) return String(node);
      let desc = node.tagName.toLowerCase();
      if (node.id) desc += '#' + node.id;
      const rawClass = typeof node.className === 'string'
        ? node.className
        : typeof node.getAttribute === 'function'
          ? String(node.getAttribute('class') || '')
          : '';
      const cls = rawClass.trim().split(/\\s+/).filter(Boolean).slice(0, 3).join('.');
      if (cls) desc += '.' + cls;
      return '<' + desc + '>';
    }

    function formatPx(n) {
      return Number(Number(n).toFixed(2));
    }

    function formatSelectorForMessage(selector) {
      if (!selector || typeof selector !== 'object') return '{}';
      try {
        return JSON.stringify(selector);
      } catch {
        return String(selector);
      }
    }

    function checkClickability(el) {
      const style = getComputedStyle(el);
      if (style.display === 'none') {
        return { clickable: false, reason: 'display:none' };
      }
      if (style.visibility === 'hidden' || style.visibility === 'collapse') {
        return { clickable: false, reason: 'visibility:' + style.visibility };
      }
      // opacity 不继承也不影响命中测试：祖先 opacity:0 时目标自己仍是 1，要沿祖先链查
      for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
        const nodeStyle = node === el ? style : getComputedStyle(node);
        const opacity = nodeStyle.opacity === '' ? 1 : Number(nodeStyle.opacity);
        if (Number.isFinite(opacity) && opacity <= 0) {
          return { clickable: false, reason: node === el ? 'opacity:0' : 'opacity:0 on ancestor ' + describeElement(node) };
        }
      }
      // 原生 disabled（含 fieldset[disabled] 连带禁用）的控件 click() 不会派发事件
      try {
        if (typeof el.matches === 'function' && el.matches(':disabled')) {
          return { clickable: false, reason: 'disabled' };
        }
      } catch {}
      let rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) {
        return { clickable: false, reason: 'size ' + formatPx(rect.width) + 'x' + formatPx(rect.height) };
      }
      // Scroll into view before hit-testing so offscreen elements are not falsely marked covered/outside viewport.
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        rect = el.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) {
          return { clickable: false, reason: 'size ' + formatPx(rect.width) + 'x' + formatPx(rect.height) };
        }
      }
      const ownerDoc = el.ownerDocument || document;
      if (ownerDoc && typeof ownerDoc.elementFromPoint === 'function') {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hit = ownerDoc.elementFromPoint(cx, cy);
        if (!hit) {
          return { clickable: false, reason: 'outside viewport (elementFromPoint returned null at ' + Math.round(cx) + ',' + Math.round(cy) + ')' };
        }
        if (hit !== el && !(typeof el.contains === 'function' && el.contains(hit))) {
          return { clickable: false, reason: 'covered by ' + describeElement(hit) };
        }
        // 目标在 iframe 里：再逐层到父文档命中测试 iframe 本身，防止父页面的遮罩盖住整个 iframe
        let px = cx;
        let py = cy;
        let win = ownerDoc.defaultView;
        for (let depth = 0; depth < 10; depth++) {
          let frame = null;
          try { frame = win && win.frameElement; } catch { frame = null; }
          if (!frame) break;
          const parentDoc = frame.ownerDocument;
          if (!parentDoc || typeof parentDoc.elementFromPoint !== 'function') break;
          const frameRect = frame.getBoundingClientRect();
          px = frameRect.left + (frame.clientLeft || 0) + px;
          py = frameRect.top + (frame.clientTop || 0) + py;
          const parentHit = parentDoc.elementFromPoint(px, py);
          if (!parentHit) {
            return { clickable: false, reason: 'containing frame outside viewport' };
          }
          if (parentHit !== frame) {
            return { clickable: false, reason: 'covered by ' + describeElement(parentHit) + ' (over containing frame)' };
          }
          win = parentDoc.defaultView;
        }
      }
      return { clickable: true };
    }

    function runAction(action) {
      const hasExplicitSelector = action.selector !== undefined && action.selector !== null;
      const rawSelector = hasExplicitSelector
        ? action.selector
        : action.element?.metadata?.selector || (action.element?.metadata?.spectraiId ? { elementId: action.element.metadata.spectraiId } : undefined);
      const selector = rawSelector !== undefined && rawSelector !== null ? normalizeInlineSelector(rawSelector) : undefined;
      const before = state(selector);
      const match = selector
        ? findMatch(selector)
        : { normalized: {}, elements: [], matchCount: 0, matchedIndex: 0, requestedIndex: 0, el: null, element: null };
      const element = match.element;
      const el = match.el;
      if (selector && match.matchCount > 1 && el) {
        warnings.push(multiMatchWarning(match.matchCount, match.matchedIndex, 'acting on'));
      }
      const warningsBefore = warnings.slice();

      if (!el && !['pressKey', 'hotkey', 'scroll'].includes(action.type)) {
        const selectorText = formatSelectorForMessage(selector);
        const notFoundMessage = match.invalidIndex
          ? 'Browser selector index must be a non-negative integer, got ' + String(match.rawIndex) + ': ' + selectorText
          : match.matchCount > 0
          ? 'Browser selector matched ' + match.matchCount + ' element(s), but index ' + match.requestedIndex + ' is out of range: ' + selectorText
          : 'Browser selector did not match an element: ' + selectorText;
        return {
          ok: false,
          before,
          after: before,
          element,
          matchCount: match.matchCount,
          matchedIndex: match.matchedIndex,
          warnings: warningsBefore,
          failure: { code: 'element_not_found', message: notFoundMessage },
        };
      }

      let method = 'dom';
      try {
        switch (action.type) {
          case 'click':
            if (action.allowHidden !== true) {
              const clickCheck = checkClickability(el);
              if (!clickCheck.clickable) {
                return {
                  ok: false,
                  before,
                  after: before,
                  element,
                  matchCount: match.matchCount,
                  matchedIndex: match.matchedIndex,
                  warnings: warningsBefore,
                  failure: {
                    code: 'element_not_clickable',
                    message: 'Element is not clickable: ' + clickCheck.reason,
                  },
                };
              }
            } else if (typeof el.scrollIntoView === 'function') {
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            }
            el.click();
            break;
          case 'type':
          case 'setValue': {
            if (!el) throw new Error('No target element');
            const value = action.value ?? action.text ?? '';
            el.focus();
            if (el.isContentEditable) {
              el.textContent = value;
            } else if (el.tagName.toLowerCase() === 'select') {
              el.value = value;
            } else {
              setNativeValue(el, value);
            }
            dispatchInputEvents(el);
            break;
          }
          case 'select': {
            if (!el) throw new Error('No target element');
            el.focus();
            el.value = action.optionValue ?? action.value ?? '';
            dispatchInputEvents(el);
            break;
          }
          case 'pressKey':
          case 'hotkey': {
            const keys = action.keys || [action.key].filter(Boolean);
            const target = el || document.activeElement || document.body;
            for (const key of keys) {
              const eventKey = keyEventName(key);
              target.dispatchEvent(new KeyboardEvent('keydown', { key: eventKey, bubbles: true, altKey: action.modifiers?.includes('Alt'), ctrlKey: action.modifiers?.includes('Control'), metaKey: action.modifiers?.includes('Meta'), shiftKey: action.modifiers?.includes('Shift') }));
              target.dispatchEvent(new KeyboardEvent('keyup', { key: eventKey, bubbles: true, altKey: action.modifiers?.includes('Alt'), ctrlKey: action.modifiers?.includes('Control'), metaKey: action.modifiers?.includes('Meta'), shiftKey: action.modifiers?.includes('Shift') }));
            }
            break;
          }
          case 'scroll': {
            const target = el || document.scrollingElement || document.documentElement;
            if (el) el.scrollIntoView({ block: action.scroll?.block || 'center', inline: action.scroll?.inline || 'nearest' });
            target.scrollBy?.({ left: action.scroll?.deltaX ?? action.scroll?.x ?? 0, top: action.scroll?.deltaY ?? action.scroll?.y ?? 0, behavior: 'instant' });
            window.scrollBy({ left: action.scroll?.deltaX ?? 0, top: action.scroll?.deltaY ?? 0, behavior: 'instant' });
            break;
          }
          case 'hover': {
            if (!el) throw new Error('No target element');
            const rect = el.getBoundingClientRect();
            const event = new MouseEvent('mouseover', { bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 });
            el.dispatchEvent(event);
            break;
          }
          case 'menu':
          case 'contextMenu': {
            if (!el) throw new Error('No target element');
            const rect = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
            break;
          }
          case 'upload': {
            // Sites usually hide input[type=file] behind a styled button: accept the input itself, a descendant, or one near an ancestor.
            const isFileInput = (node) => node && node.tagName && node.tagName.toLowerCase() === 'input' && lower(node.type) === 'file';
            let input = isFileInput(el) ? el : null;
            for (let scope = el; !input && scope && scope !== document.documentElement; scope = scope.parentElement) {
              input = scope.querySelector ? scope.querySelector('input[type=file]') : null;
            }
            if (!input) {
              return { ok: false, before, after: before, element, matchCount: match.matchCount, matchedIndex: match.matchedIndex, method: 'not-supported', warnings: warningsBefore, failure: { code: 'element_not_found', message: 'No input[type=file] at or around the selected element.', details: { fileInputsOnPage: document.querySelectorAll('input[type=file]').length } } };
            }
            const token = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2);
            input.setAttribute('data-spectrai-upload', token);
            return { ok: true, before, after: before, element, matchCount: match.matchCount, matchedIndex: match.matchedIndex, method: 'cdp-dom', uploadToken: token, warnings: warnings.slice() };
          }
          default:
            method = 'not-supported';
            return { ok: false, before, after: before, element, matchCount: match.matchCount, matchedIndex: match.matchedIndex, method, warnings: warningsBefore, failure: { code: 'unsupported_action', message: 'Unsupported browser action: ' + action.type } };
        }
      } catch (error) {
        return { ok: false, before, after: before, element, matchCount: match.matchCount, matchedIndex: match.matchedIndex, method, warnings: warningsBefore, failure: { code: 'internal_error', message: error.message || String(error) } };
      }

      const after = state(selector);
      // 回执里的 element 是「实际点的那个」（派发前快照）；派发后的页面状态看 after，别重跑选择器指到别的元素
      return { ok: true, before, after, element, method, matchCount: match.matchCount, matchedIndex: match.matchedIndex, warnings: warnings.slice() };
    }

    if (__spectraiTask === 'snapshot') return snapshot(__spectraiPayload.selector, __spectraiPayload.maxElements);
    if (__spectraiTask === 'find') {
      const match = findMatch(__spectraiPayload.selector);
      if (match.matchCount > 1 && match.el) {
        warnings.push(multiMatchWarning(match.matchCount, match.matchedIndex, 'returning'));
      }
      return { element: match.element, matchCount: match.matchCount, matchedIndex: match.matchedIndex, warnings };
    }
    if (__spectraiTask === 'state') return state(__spectraiPayload.selector);
    if (__spectraiTask === 'action') return runAction(__spectraiPayload.action);
    return { warnings, failure: { code: 'unsupported_task', message: __spectraiTask } };
  })()`
}
