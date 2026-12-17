/**
 * Toast notification utility (v2 UI primitives)
 */
export function showToast(message, type = 'info') {
  if (typeof document === 'undefined') return;
  const mapped =
    type === 'danger' || type === 'error'
      ? 'error'
      : type === 'success' || type === 'ok'
      ? 'success'
      : 'info';
  if (window.UI && window.UI.toast) {
    window.UI.toast.show(message, mapped);
  }
}

export default { showToast };
