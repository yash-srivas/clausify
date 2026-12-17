document.addEventListener('DOMContentLoaded', function () {
  var modeBtn = document.getElementById('sgModeBtn');
  if (modeBtn) {
    modeBtn.addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-mode') === 'dark' ? 'light' : 'dark';
      window.__clausifySetMode(cur);
    });
  }
  document.querySelectorAll('[data-set-mode]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      window.__clausifySetMode(btn.getAttribute('data-set-mode'));
      UI.dropdown.closeAll();
    });
  });
  var toastBtn = document.getElementById('sgToastBtn');
  if (toastBtn) {
    toastBtn.addEventListener('click', function () {
      UI.toast.show('Saved changes to playbook.', 'success');
    });
  }
});
