import {el, button} from "./controls.mjs";
import {wordlist} from "./crypto-lib.js";
import {defaultWordCount, knownWord} from "./vault.mjs";

export function lengthPicker(onChange) {
  const group = el("fieldset", "", "phrase-length");
  group.append(el("legend", "Recovery phrase"));
  for (const count of [12, 24]) {
    const label = el("label", count + " words");
    const choice = el("input");
    choice.type = "radio";
    choice.name = "word-count";
    choice.value = String(count);
    choice.checked = count === defaultWordCount;
    choice.onchange = () => onChange(count);
    label.prepend(choice);
    group.append(label);
  }
  return group;
}

// Use only the prefix the user typed and the bundled public dictionary.
// This component never receives the expected phrase.
export function phraseFields(count, status) {
  const grid = el("div", "", "phrase");
  const toolbar = el("div", "", "phrase-toolbar");
  const progress = el("span");
  const toggle = button("", () => reveal(fields[0].type === "password"));
  toolbar.append(progress, toggle);
  const menu = el("div", "", "word-options");
  menu.id = "word-options";
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "Word suggestions");
  menu.hidden = true;
  let active, selected = -1, hideTimer;

  function close() {
    if (active) {
      active.setAttribute("aria-expanded", "false");
      active.removeAttribute("aria-activedescendant");
      active.removeAttribute("aria-controls");
    }
    active = undefined;
    selected = -1;
    menu.hidden = true;
    menu.replaceChildren();
  }
  function resetMask() {
    clearTimeout(hideTimer);
    if (toggle.getAttribute("aria-pressed") === "true" && fields.some(field => field.value))
      hideTimer = setTimeout(() => reveal(false), 30000);
  }
  function reveal(visible) {
    clearTimeout(hideTimer);
    close();
    for (const field of fields) field.type = visible ? "text" : "password";
    toggle.textContent = visible ? "Hide typed words" : "Show typed words";
    toggle.setAttribute("aria-pressed", String(visible));
    resetMask();
  }
  function update() {
    const filled = fields.filter(field => field.value).length;
    resetMask();
    progress.textContent = filled + " of " + fields.length + " entered";
    status.textContent = "";
  }
  function accept(field, word) {
    close();
    field.value = word;
    field.removeAttribute("aria-invalid");
    update();
    const next = fields[fields.indexOf(field) + 1];
    if (next) next.focus();
  }
  function suggest(field) {
    close();
    const prefix = field.value;
    if (prefix.length < 2 || document.activeElement !== field) return;
    const matches = wordlist.filter(word => word.startsWith(prefix));
    // "act" is also the start of "action". Keep typing or confirm with Space.
    if (matches.length === 1 && matches[0] === prefix) {
      accept(field, prefix);
      return;
    }
    if (!matches.length || field.type === "password") return;
    active = field;
    field.parentElement.append(menu);
    field.setAttribute("aria-controls", menu.id);
    field.setAttribute("aria-expanded", "true");
    matches.forEach((word, index) => {
      const option = el("div", word);
      option.id = "suggestion-" + index;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      option.onmousedown = event => event.preventDefault();
      option.onclick = () => accept(field, word);
      menu.append(option);
    });
    const rect = field.getBoundingClientRect();
    const below = Math.min(innerHeight, grid.getBoundingClientRect().bottom + 14) - rect.bottom;
    const above = below < Math.min(130, 42 * matches.length + 12) && rect.top > below;
    menu.classList.toggle("above", above);
    const space = above ? rect.top : below;
    menu.style.maxHeight = Math.min(172, Math.max(48, space - 10)) + "px";
    menu.hidden = false;
    menu.scrollTop = 0;
  }
  function keydown(event) {
    if (event.isComposing) return;
    const field = event.currentTarget;
    if (active === field) {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const options = menu.children;
        if (selected >= 0) options[selected].setAttribute("aria-selected", "false");
        selected = event.key === "ArrowDown" ? (selected + 1) % options.length :
          (selected <= 0 ? options.length : selected) - 1;
        const option = options[selected];
        option.setAttribute("aria-selected", "true");
        field.setAttribute("aria-activedescendant", option.id);
        option.scrollIntoView({block:"nearest"});
        return;
      }
    }
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      const word = selected >= 0 ? menu.children[selected].textContent : field.value;
      if (knownWord(word)) accept(field, word);
      else if (active === field && menu.childElementCount === 1)
        accept(field, menu.firstElementChild.textContent);
      else if (word) field.setAttribute("aria-invalid", "true");
    }
  }
  function addField(index) {
    const box = el("div", "", "word-box");
    const label = el("label", String(index));
    const field = el("input");
    field.id = label.htmlFor = "word-" + index;
    field.type = toggle.getAttribute("aria-pressed") === "true" ? "text" : "password";
    field.setAttribute("aria-label", "Word " + index);
    field.setAttribute("aria-describedby", "status");
    field.setAttribute("role", "combobox");
    field.setAttribute("aria-autocomplete", "list");
    field.setAttribute("aria-expanded", "false");
    field.autocomplete = "off";
    field.autocapitalize = "none";
    field.setAttribute("autocorrect", "off");
    field.spellcheck = false;
    field.maxLength = 10;
    field.onpaste = event => event.preventDefault();
    field.onbeforeinput = event => {
      if (event.inputType?.startsWith("insertFrom")) event.preventDefault();
    };
    field.oninput = event => {
      if (event.isComposing) return;
      field.removeAttribute("aria-invalid");
      field.value = field.value.trim().toLowerCase();
      update();
      if (event.inputType?.startsWith("delete")) close();
      else suggest(field);
    };
    field.onkeydown = keydown;
    field.onblur = close;
    box.append(label, field);
    grid.append(box);
    return field;
  }
  const fields = [];
  function resize(size) {
    close();
    for (const field of fields.splice(size)) {
      field.value = "";
      field.parentElement.remove();
    }
    while (fields.length < size) fields.push(addField(fields.length + 1));
    update();
  }
  resize(count);
  reveal(true);
  return {grid, toolbar, fields, resize, hide: () => reveal(false)};
}
