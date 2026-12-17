export const el = (tag, text = "", cls = "") => {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = cls;
  return node;
};
export function button(text, action, cls = "") {
  const node = el("button", text, cls);
  node.onclick = action;
  return node;
}
export function input(label, id, container = document.querySelector("main")) {
  const node = el("label", label),
    field = el("input");
  field.id = id;
  field.type = "password";
  field.autocomplete = "off";
  field.spellcheck = false;
  field.autocapitalize = "none";
  field.maxLength = 256;
  node.append(field);
  container.append(node);
  return field;
}
