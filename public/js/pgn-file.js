(() => {
  document.addEventListener('change', (event) => {
    const input = event.target.closest?.('input[data-pgn-file]');
    if (!input) return;
    const file = input.files?.[0];
    if (!file) return;
    const form = input.closest('form');
    const textarea = form?.querySelector('textarea[name="pgn"]');
    if (!textarea) return;
    const reader = new FileReader();
    reader.onload = () => {
      textarea.value = String(reader.result || '');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    };
    reader.onerror = () => {
      input.value = '';
    };
    reader.readAsText(file);
    input.value = '';
  });
})();
