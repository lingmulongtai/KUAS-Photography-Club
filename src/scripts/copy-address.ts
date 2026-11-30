document.querySelectorAll('[data-email-contact]').forEach(contact => {
  const button = contact.querySelector<HTMLButtonElement>('[data-copy]')!;
  const address = contact.querySelector<HTMLElement>('.select')!;
  const label = button.textContent;
  let latest = 0;
  let resetTimer: number | undefined;

  button.addEventListener('click', async () => {
    const attempt = ++latest;
    window.clearTimeout(resetTimer);
    button.textContent = label;
    let copied = false;
    try {
      await navigator.clipboard.writeText(button.dataset.copy ?? '');
      copied = true;
    } catch {
      // The address remains selectable when the browser denies clipboard access.
    }
    if (attempt !== latest) return;
    const en = document.documentElement.lang === 'en';
    if (copied) {
      button.textContent = en ? 'Copied' : 'コピーしました';
    } else {
      window.getSelection()?.selectAllChildren(address);
      button.textContent = en ? 'Selected' : '選択しました';
    }
    resetTimer = window.setTimeout(() => { button.textContent = label; }, 2000);
  });
});
