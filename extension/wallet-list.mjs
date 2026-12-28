import {button, el} from "./controls.mjs";
import {walletList, renameWallet, prepareAddition, setupRecord, switchWallet, unlocked} from "./vault.mjs";

export async function walletPicker(record, canManage, launch, live) {
  const strip = document.querySelector(".network-strip");
  const list = await walletList();
  if (!live() || (record.slot ?? "root") !== list.active) return;
  const active = list.wallets.find(item => item.id === list.active);
  const trigger = button("", show);
  trigger.id = "wallet-picker";
  trigger.title = "Manage wallets";
  trigger.setAttribute("aria-label", "Manage wallets, " + active.name);
  trigger.setAttribute("aria-haspopup", "dialog");
  const name = el("span", active.name);
  trigger.append(name);
  const lock = strip.querySelector("#lock-now");
  strip.insertBefore(trigger, lock);
  async function show() {
    if (document.querySelector("#wallet-list") || !live()) return;
    const dialog = el("dialog");
    dialog.id = "wallet-list";
    dialog.setAttribute("aria-labelledby", "wallet-list-title");
    const header = el("div", "", "picker-title");
    const title = el("h2", "Wallets");
    title.id = "wallet-list-title";
    const close = button("×", () => dialog.close());
    close.setAttribute("aria-label", "Close wallets");
    header.append(title, close);
    const rows = el("div", "", "picker-rows");
    const note = el("p", "", "picker-notice");
    note.setAttribute("role", "alert");
    dialog.append(header, rows, note);
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();

    async function run(fn) {
      if (dialog.hasAttribute("aria-busy") || !live()) return;
      dialog.setAttribute("aria-busy", "true");
      note.textContent = "";
      try { await fn(); }
      catch (error) {
        note.textContent = /^(Choose |Finish |Close |Wait |Wallet changed)/.test(error.message)
          ? error.message : "Couldn’t update the wallet. Reopen the list and try again.";
      } finally { dialog.removeAttribute("aria-busy"); }
    }
    function rename() {
      title.textContent = "Rename wallet";
      note.textContent = "";
      const previous = Array.from(rows.childNodes);
      const form = el("form", "", "picker-edit");
      const label = el("label", "Wallet name");
      const field = el("input");
      field.value = name.textContent;
      field.maxLength = 24;
      field.autocomplete = "off";
      field.spellcheck = false;
      label.append(field);
      const actions = el("div", "", "picker-actions");
      const save = el("button", "Save name");
      save.type = "submit";
      const cancel = button("Cancel", () => {
        note.textContent = "";
        title.textContent = "Wallets";
        rows.replaceChildren(...previous);
        rows.querySelector(".picker-rename").focus();
      });
      cancel.type = "button";
      actions.append(cancel, save);
      form.append(label, actions);
      form.onsubmit = event => {
        event.preventDefault();
        const next = field.value.trim();
        run(async () => {
          if (!await unlocked(record)) throw Error();
          await renameWallet(record, next);
          name.textContent = next;
          trigger.setAttribute("aria-label", "Manage wallets, " + next);
          dialog.close();
        });
      };
      rows.replaceChildren(form);
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
      field.oninput = () => { note.textContent = ""; };
    }

    await run(async () => {
      const [current, draft] = await Promise.all([walletList(), setupRecord()]);
      if (!live() || list.active !== current.active) throw Error("Wallet changed. Reopen the list.");
      const choices = el("div", "", "picker-choices");
      for (const item of current.wallets) {
        const selected = item.id === current.active;
        const row = button("", () => {
          if (selected) return dialog.close();
          run(async () => {
            await switchWallet(record, item.id);
            dialog.close();
          });
        });
        if (selected) row.setAttribute("aria-current", "true");
        row.append(el("span", item.name), el("small", selected ? "Selected" : "Switch"));
        choices.append(row);
      }
      rows.append(choices);
      if (current.wallets.length > 1)
        rows.append(el("p", "Switching locks this wallet. Unlock the next one with its own password."));
      if (canManage) {
        const actions = el("div", "", "picker-actions");
        const add = mode => event => run(async () => {
          const source = event.currentTarget;
          await prepareAddition(record);
          if (!live() || !dialog.open) return;
          await launch({currentTarget:source}, mode);
          dialog.close();
        });
        if (draft) actions.append(button("Resume setup", add("add"), "primary"));
        else actions.append(button("Create wallet", add("add"), "primary"), button("Restore wallet", add("restore")));
        rows.append(actions, button("Rename current wallet", rename, "picker-rename"));
      } else rows.append(el("p", "Unlock this wallet to create, restore or rename a wallet."));
    });
  }
}
