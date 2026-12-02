// Some publishers reveal sections when their headings enter the viewport.
// Visit a bounded set of positions from the original page and restore its scroll.
export async function revealDocumentHeadings() {
  const top = window.scrollY;
  const left = window.scrollX;
  const visibility = { checkVisibilityCSS: true };
  const painted = { ...visibility, checkOpacity: true };
  const headings = Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6")).filter(heading => {
    const rect = heading.getBoundingClientRect();
    return rect.width && rect.height && rect.right > 0 && rect.left < innerWidth &&
      (rect.top >= innerHeight || rect.bottom <= 0) && !heading.closest('[inert], [aria-hidden="true"], details:not([open])') &&
      heading.checkVisibility(visibility) && !heading.checkVisibility(painted);
  });
  if (!headings.length) return;
  const positions = [];
  try {
    for (const heading of headings) {
      if (positions.length >= 6) break;
      if (!heading.isConnected || heading.checkVisibility(painted)) continue;
      const y = Math.max(0, window.scrollY + heading.getBoundingClientRect().top - innerHeight / 2);
      if (positions.some(previous => Math.abs(previous - y) < innerHeight / 2)) continue;
      positions.push(y);
      window.scrollTo({ top: y, left, behavior: "instant" });
      for (let attempt = 0; attempt < 8 && !heading.checkVisibility(painted); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 60));
      }
    }
  } finally {
    window.scrollTo({ top, left, behavior: "instant" });
    await new Promise(resolve => requestAnimationFrame(resolve));
  }
}

// Runs inside Chromium. Copy from the live, styled document into a detached document
// so extraction neither changes the page nor includes inactive responsive layouts.
export function snapshotRenderedDocument(limit) {
  const size = new Blob([document.documentElement.outerHTML]).size;
  if (size > limit) return { bytes: size };

  const snapshot = document.implementation.createHTMLDocument(document.title);
  const base = snapshot.createElement("base");
  base.href = document.baseURI;
  snapshot.head.append(base);
  for (const meta of document.head?.querySelectorAll("meta[name], meta[property]") || []) {
    snapshot.head.append(snapshot.importNode(meta, false));
  }

  // Chromium can report an SVG path as visible under a display:none group.
  const displayedBranches = new WeakMap();
  function displayedBranch(element) {
    if (!element) return true;
    if (displayedBranches.has(element)) return displayedBranches.get(element);
    const style = getComputedStyle(element);
    const shown = style.display !== "none" && style.opacity !== "0" && style.contentVisibility !== "hidden" &&
      displayedBranch(element.parentElement);
    displayedBranches.set(element, shown);
    return shown;
  }
  function visibleSvgElement(element) {
    return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && displayedBranch(element);
  }

  function copySvg(svg, parent) {
    const labels = [];
    function add(label, link) {
      if (!label?.trim()) return;
      const href = link?.getAttribute("href") || link?.getAttributeNS("http://www.w3.org/1999/xlink", "href");
      labels.push({ text: label.trim(), href });
    }
    for (const text of svg.querySelectorAll("text")) {
      if (!visibleSvgElement(text) || !text.getBoundingClientRect().width) continue;
      const lines = text.querySelectorAll(":scope > tspan.line");
      const label = lines.length ? Array.from(lines, line => line.textContent).join(" ") : text.textContent;
      add(label, text.closest("a"));
    }
    const name = accessibleLabel(svg) || svg.querySelector(":scope > title")?.textContent;
    if (name && !labels.some(label => label.text === name)) labels.unshift({ text: name });
    const description = referencedText(svg, "aria-describedby") || svg.getAttribute("aria-description") ||
      svg.querySelector(":scope > desc")?.textContent;
    if (description && !labels.some(label => label.text === description)) add(description);
    if (!labels.length) return;
    const box = snapshot.createElement(labels.length === 1 ? "span" : "div");
    for (const [i, label] of labels.entries()) {
      if (i) box.append(" · ");
      if (label.href) {
        const link = snapshot.createElement("a");
        link.setAttribute("href", label.href);
        link.textContent = label.text;
        box.append(link);
      } else box.append(label.text);
    }
    parent.append(box);
  }

  function referencedText(element, attribute) {
    const ids = (element.getAttribute(attribute) || "").trim().split(/\s+/);
    return ids.map(id => id && element.getRootNode().getElementById?.(id)?.textContent.trim()).filter(Boolean).join(" ");
  }

  function accessibleLabel(element) {
    return referencedText(element, "aria-labelledby") || element.getAttribute("aria-label") || "";
  }

  function appendPlotValues(plot, container) {
    // Read only marks actually drawn in a Plotly SVG. Its calculated coordinates
    // account for category order, dates and aggregation. Raw trace arrays may
    // include hidden series or points outside the current axis range.
    const traces = new Map();
    const layout = plot._fullLayout;
    if (!layout) return;
    function axisFor(id) {
      if (/^[xy]\d*$/.test(id)) return layout[id[0] + "axis" + id.slice(1)];
    }
    function axisValue(id, coordinate) {
      const axis = axisFor(id);
      if (!Number.isFinite(coordinate)) return;
      if (!["linear", "category", "date"].includes(axis?.type) ||
          typeof axis.c2p !== "function" || typeof axis.c2d !== "function") return;
      try {
        const pixel = axis.c2p(coordinate);
        if (!Number.isFinite(pixel) || !Number.isFinite(axis._length) || pixel < -0.5 || pixel > axis._length + 0.5) return;
        const value = axis.c2d(coordinate);
        if (typeof value === "string" || Number.isFinite(value)) return value;
      } catch {
        // An incompatible Plotly axis still has its visible SVG labels.
      }
    }
    for (const mark of plot.querySelectorAll(".pielayer .slice path.surface, .barlayer .point path, .scatterlayer .points path.point")) {
      const point = mark.__data__;
      const trace = point?.trace || mark.closest("g.trace")?.__data__?.[0]?.trace;
      if (!point || !trace || trace.visible !== true || !visibleSvgElement(mark)) continue;
      let x, y;
      if (trace.type === "pie" && !point.hidden) {
        x = point.label;
        y = point.v;
      } else if (trace.type === "bar" && !layout.barnorm) {
        const horizontal = trace.orientation === "h";
        const position = axisValue(horizontal ? trace.yaxis : trace.xaxis, point.p);
        const valueAxis = axisFor(horizontal ? trace.xaxis : trace.yaxis);
        if (position == null || valueAxis?.type !== "linear" || !Number.isFinite(point.s) ||
            !Number.isFinite(point.b) || !Array.isArray(valueAxis.range) || valueAxis.range.length !== 2 ||
            !valueAxis.range.every(Number.isFinite)) continue;
        const end = point.b + point.s;
        if (Math.max(point.b, end) < Math.min(...valueAxis.range) || Math.min(point.b, end) > Math.max(...valueAxis.range)) continue;
        x = horizontal ? point.s : position;
        y = horizontal ? position : point.s;
      } else if (trace.type === "scatter" && !trace.stackgroup) {
        x = axisValue(trace.xaxis, point.x);
        y = axisValue(trace.yaxis, point.y);
      }
      if (x == null || y == null) continue;
      if (!traces.has(trace)) traces.set(trace, []);
      traces.get(trace).push([x, y]);
    }
    for (const [trace, points] of traces) {
      const name = plot.data?.[trace.index]?.name;
      const caption = snapshot.createElement("p");
      caption.textContent = name ? `Plotted values (${name})` : "Plotted values";
      const table = snapshot.createElement("table");
      const header = table.createTHead().insertRow();
      for (const label of trace.type === "pie" ? ["Label", "Value"] : ["X", "Y"]) {
        const th = snapshot.createElement("th");
        th.textContent = label;
        header.append(th);
      }
      const body = table.createTBody();
      for (const pair of points) {
        const row = body.insertRow();
        for (const value of pair) row.insertCell().textContent = String(value);
      }
      container.append(caption, table);
    }
  }

  function describeIconGroup(element) {
    // Some sites communicate a value entirely by recoloring a row of icon-font glyphs.
    // Describe the observed sequence when the publisher supplies no text equivalent.
    if (element.childElementCount < 2) return "";
    const icons = Array.from(element.children);
    if (!icons.every(icon => /^(i|span)$/.test(icon.localName) && !icon.childNodes.length) ||
        element.textContent.trim()) return "";
    const runs = [];
    let firstGlyph;
    let firstFont;
    for (const icon of icons) {
      const before = getComputedStyle(icon, "::before");
      const glyph = before.content.match(/^"([\p{Co}\p{S}]\uFE0F?)"$/u)?.[1];
      if (!glyph || before.display === "none" || before.visibility !== "visible" || before.opacity === "0" ||
          getComputedStyle(icon).opacity === "0" || !icon.getBoundingClientRect().width) return "";
      if (firstGlyph && (glyph !== firstGlyph || before.fontFamily !== firstFont)) return "";
      firstGlyph = glyph;
      firstFont = before.fontFamily;
      if (runs.at(-1)?.color === before.color) runs.at(-1).count++;
      else runs.push({ color: before.color, count: 1 });
    }
    const label = accessibleLabel(element) || element.title;
    if (label) return label;
    const symbol = /\p{Co}/u.test(firstGlyph) ? "icons" : `“${firstGlyph}” symbols`;
    const colors = runs.map(run => `${run.count} × ${run.color}`).join(", ");
    return `[Visual: ${icons.length} unlabeled ${symbol}. CSS colors in source order: ${colors}]`;
  }

  function isDuplicateOverlay(element, style) {
    if (style.position !== "absolute" || !element.closest("a, button") || !(element instanceof HTMLElement)) return false;
    const sibling = element.previousElementSibling;
    if (!(sibling instanceof HTMLElement) || element.querySelector("a, button, img, input, svg") ||
        !sibling.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const text = element.innerText.trim();
    if (!text || sibling.innerText.trim() !== text) return false;
    const a = element.getBoundingClientRect(), b = sibling.getBoundingClientRect();
    return a.width > 0 && a.height > 0 && ["top", "bottom", "left", "right"].every(edge => Math.abs(a[edge] - b[edge]) <= 1);
  }

  function copyElement(element, parent) {
    if (element.matches("script, style, link, template, noscript")) return;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.contentVisibility === "hidden" || style.opacity === "0" || isDuplicateOverlay(element, style)) return;
    // A descendant can override inherited visibility:hidden.
    const visible = style.visibility !== "hidden" && style.visibility !== "collapse";
    if (visible && element instanceof SVGSVGElement && !element.ownerSVGElement) {
      copySvg(element, parent);
      return;
    }
    const copy = visible ? snapshot.importNode(element, false) : snapshot.createDocumentFragment();
    if (visible) copy.removeAttribute("hidden"); // CSS can override the HTML attribute.
    // HTML serialization normally records the initial control state.
    if (visible && element instanceof HTMLInputElement) {
      if (["hidden", "password", "file"].includes(element.type)) copy.removeAttribute("value");
      else if (element.value || element.hasAttribute("value")) copy.setAttribute("value", element.value);
      copy.toggleAttribute("checked", element.checked);
      if (element.type === "checkbox") {
        if (element.indeterminate) copy.setAttribute("aria-checked", "mixed");
        else copy.removeAttribute("aria-checked");
      }
      if (element.type === "file" && element.files.length) {
        copy.type = "text";
        copy.setAttribute("value", Array.from(element.files, file => file.name).join(", "));
      }
    }
    if (visible && element instanceof HTMLTextAreaElement) {
      copy.textContent = element.value;
      parent.append(copy);
      return;
    }
    if (visible && element instanceof HTMLSelectElement) {
      if (!element.multiple && element.size <= 1) {
        const selected = element.selectedOptions[0];
        if (selected) copy.append(new Option(selected.label, selected.value, true, true));
      } else {
        const list = snapshot.importNode(element, true);
        const options = Array.from(list.options);
        for (const [i, option] of Array.from(element.options).entries()) {
          options[i].toggleAttribute("selected", option.selected);
          const group = option.closest("optgroup");
          if (getComputedStyle(option).display === "none" || (group && getComputedStyle(group).display === "none")) {
            options[i].remove();
          }
        }
        for (const group of list.querySelectorAll("optgroup")) {
          if (!group.children.length) group.remove();
        }
        parent.append(list);
        return;
      }
      parent.append(copy);
      return;
    }
    if (visible && element.localName === "span" && style.display === "block" && element.closest("pre")) {
      copy.setAttribute("data-web2md-code-line", "");
    }
    if (visible) {
      const icons = describeIconGroup(element);
      if (icons) {
        copy.textContent = icons;
        parent.append(copy);
        return;
      }
    }
    if (visible && element instanceof HTMLImageElement && element.currentSrc) {
      copy.setAttribute("src", element.currentSrc);
      copy.removeAttribute("srcset");
      copy.removeAttribute("sizes");
      // A high-resolution source can be a small icon inside a control or table.
      const width = Math.round(element.width);
      const height = Math.round(element.height);
      if (width > 0 && height > 0 && (width < element.naturalWidth || height < element.naturalHeight)) {
        copy.setAttribute("width", width);
        copy.setAttribute("height", height);
      }
    }
    if (element instanceof HTMLIFrameElement) {
      const box = element.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) return;
    }
    let children = (element.shadowRoot || element).childNodes;
    if (element instanceof HTMLDetailsElement && !element.open) {
      const summary = element.querySelector(":scope > summary");
      children = summary ? [summary] : [];
    }
    if (element instanceof HTMLSlotElement) {
      const assigned = element.assignedNodes({ flatten: true });
      if (assigned.length) children = assigned;
    }
    const literalLayout = element.closest("pre, code, svg");
    const layoutItems = /flex|grid/.test(style.display);
    const controls = "button, input, select, a[href], [role=tab], [role=option]";
    let previous;
    for (const child of children) {
      const last = copy.lastChild;
      if (child.nodeType === Node.ELEMENT_NODE) copyElement(child, copy);
      else if (visible && child.nodeType === Node.TEXT_NODE) {
        let text = child.data;
        if (style.textTransform !== "none" && element instanceof HTMLElement && element.childNodes.length === 1 && text.trim()) {
          const displayed = element.innerText.trim();
          if (displayed) text = text.replace(/\S[\s\S]*\S|\S/, () => displayed);
        }
        copy.append(text);
      }
      if (literalLayout || last === copy.lastChild || (child.nodeType === Node.TEXT_NODE && !child.data.trim())) continue;
      const control = child.nodeType === Node.ELEMENT_NODE && child.matches(controls);
      if (!layoutItems && !control) {
        previous = undefined;
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(child);
      const rect = child.nodeType === Node.TEXT_NODE ? range.getBoundingClientRect() : child.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      // Markdown already separates block elements. Inline labels need the
      // spaces or line breaks supplied by the layout rather than by the HTML.
      const block = /^(address|article|aside|blockquote|div|dl|fieldset|figure|footer|form|h[1-6]|header|li|main|nav|ol|p|section|table|ul)$/.test(child.localName);
      const group = child.nodeType === Node.ELEMENT_NODE && /flex|grid/.test(getComputedStyle(child).display);
      if (previous && !block && !previous.block) {
        const box = previous.rect;
        const newLine = rect.top >= box.bottom - 0.5 || rect.bottom <= box.top + 0.5;
        const gap = rect.left > box.right + 0.5 || rect.right < box.left - 0.5;
        if (newLine || gap || (layoutItems && ((control && previous.control) || (group && previous.group)))) {
          const separator = newLine && !element.closest("a") ? snapshot.createElement("br") : snapshot.createTextNode(" ");
          copy.insertBefore(separator, last ? last.nextSibling : copy.firstChild);
        }
      }
      previous = { rect, block, control, group };
    }
    if (visible && element instanceof HTMLElement && element.matches("a[href], button") && !copy.querySelector("img[alt]:not([alt=''])")) {
      const text = element.innerText.trim();
      const label = accessibleLabel(element);
      // An icon can have its own SVG title and a more specific action name.
      // Opacity-zero tooltip text can also name an otherwise empty action.
      const iconName = !text && !element.querySelector("svg text") && label;
      const name = iconName || (!copy.textContent.trim() && (label || text || element.title));
      if (name) {
        if (copy.querySelector("img")) copy.append(" ", name);
        else copy.replaceChildren(name);
      }
    }
    if (visible && element.classList.contains("js-plotly-plot")) appendPlotValues(element, copy);
    parent.append(copy);
  }

  if (document.body) {
    // Start at the body itself to respect its visibility.
    const fragment = snapshot.createDocumentFragment();
    copyElement(document.body, fragment);
    if (fragment.firstElementChild?.localName === "body") snapshot.body.replaceWith(fragment.firstElementChild);
    else snapshot.body.replaceChildren(fragment);
  }
  const html = snapshot.documentElement.outerHTML;
  const bytes = new Blob([html]).size;
  return bytes > limit ? { bytes } : { bytes, html, url: document.URL };
}
