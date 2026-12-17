/**
 * Admin Users Controller
 */
import { api } from '../api.js';
import { requireAuth, renderNavbar } from '../auth.js';
import { showToast } from '../toast.js';

let users = [];
const esc = (s) => (window.UI ? window.UI.escapeHtml(s) : String(s ?? ''));

document.addEventListener('DOMContentLoaded', async () => {
  const admin = requireAuth(['admin']);
  if (!admin) return;

  renderNavbar('admin-users');
  setupUserForm();
  setupResetPasswordForm();
  await loadUsers();
});

async function loadUsers() {
  const tbody = document.getElementById('usersTableBody');
  try {
    const res = await api.get('/admin/users');
    users = Array.isArray(res) ? res : (res.users || []);
    renderTable();
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="sev-high-text">Failed to load users: ${esc(err.message)}</td></tr>`;
  }
}

function renderTable() {
  const tbody = document.getElementById('usersTableBody');
  if (users.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6"><div class="empty-state">No users found.</div></td></tr>';
    return;
  }

  tbody.innerHTML = users
    .map((u) => {
      const roleLabel = u.role ? u.role.charAt(0).toUpperCase() + u.role.slice(1) : 'User';
      const statusHtml = u.is_active
        ? '<span class="status-text"><span class="dot dot-ok"></span>Active</span>'
        : '<span class="status-text text-muted"><span class="dot"></span>Inactive</span>';

      const lastLogin = u.last_login_at
        ? new Date(u.last_login_at).toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : 'Never';
      const createdDate = u.created_at
        ? new Date(u.created_at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
        : '—';

      return `
        <tr>
          <td>
            <div style="font-weight:500;">${esc(u.name)}</div>
            <div class="text-xs text-muted">${esc(u.email)}</div>
          </td>
          <td class="text-muted">${esc(roleLabel)}</td>
          <td>${statusHtml}</td>
          <td class="text-muted" style="white-space:nowrap;">${createdDate}</td>
          <td class="text-muted" style="white-space:nowrap;">${lastLogin}</td>
          <td class="table-actions">
            <div class="dropdown">
              <button type="button" class="btn btn-ghost btn-sm" data-dropdown-toggle aria-label="User actions">...</button>
              <div class="dropdown-menu" role="menu">
                <button type="button" class="dropdown-item edit-user-btn" data-id="${esc(u.id)}" role="menuitem">Edit</button>
                <button type="button" class="dropdown-item reset-pass-btn" data-id="${esc(u.id)}" role="menuitem">Reset password</button>
                <div class="dropdown-divider"></div>
                <button type="button" class="dropdown-item ${u.is_active ? 'dropdown-item-danger' : ''} toggle-status-btn" data-id="${esc(u.id)}" data-active="${u.is_active}" role="menuitem">
                  ${u.is_active ? 'Deactivate' : 'Activate'}
                </button>
              </div>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  if (window.UI) window.UI.dropdown.init(tbody);

  tbody.querySelectorAll('.edit-user-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (window.UI) window.UI.dropdown.closeAll();
      openEditModal(btn.getAttribute('data-id'));
    });
  });

  tbody.querySelectorAll('.reset-pass-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (window.UI) window.UI.dropdown.closeAll();
      openResetModal(btn.getAttribute('data-id'));
    });
  });

  tbody.querySelectorAll('.toggle-status-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (window.UI) window.UI.dropdown.closeAll();
      const id = btn.getAttribute('data-id');
      const isCurrentlyActive = btn.getAttribute('data-active') === 'true';
      const newStatus = !isCurrentlyActive;

      if (isCurrentlyActive) {
        const ok = await window.UI.confirm({
          title: 'Deactivate user',
          message: 'This user will no longer be able to sign in.',
          confirmText: 'Deactivate',
          danger: true,
        });
        if (!ok) return;
      }

      try {
        await api.patch(`/admin/users/${id}/status`, { is_active: newStatus });
        showToast(`User ${newStatus ? 'activated' : 'deactivated'}.`, 'success');
        await loadUsers();
      } catch (err) {
        showToast('Failed to update status: ' + err.message, 'error');
      }
    });
  });
}

function openCreateModal() {
  const form = document.getElementById('userForm');
  form.reset();
  document.getElementById('editUserId').value = '';
  document.getElementById('userModalLabel').textContent = 'Add user';
  document.getElementById('passwordGroup').classList.remove('hidden');
  document.getElementById('userPasswordInput').setAttribute('required', 'true');
  window.UI.modal.open('userModal');
}

function openEditModal(userId) {
  const user = users.find((u) => u.id === userId);
  if (!user) return;

  document.getElementById('editUserId').value = user.id;
  document.getElementById('userNameInput').value = user.name;
  document.getElementById('userEmailInput').value = user.email;
  document.getElementById('userRoleSelect').value = user.role;
  document.getElementById('userModalLabel').textContent = 'Edit user';
  document.getElementById('passwordGroup').classList.add('hidden');
  document.getElementById('userPasswordInput').removeAttribute('required');

  window.UI.modal.open('userModal');
}

function openResetModal(userId) {
  const user = users.find((u) => u.id === userId);
  if (!user) return;

  document.getElementById('resetUserId').value = user.id;
  document.getElementById('resetUserName').textContent = `${user.name} (${user.email})`;
  document.getElementById('newPasswordInput').value = '';
  window.UI.modal.open('resetPasswordModal');
}

function setupUserForm() {
  const form = document.getElementById('userForm');
  const addBtn = document.getElementById('addUserBtn');
  if (addBtn) addBtn.addEventListener('click', openCreateModal);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('editUserId').value;
    const name = document.getElementById('userNameInput').value.trim();
    const email = document.getElementById('userEmailInput').value.trim();
    const role = document.getElementById('userRoleSelect').value;
    const password = document.getElementById('userPasswordInput').value;

    const saveBtn = document.getElementById('saveUserBtn');
    saveBtn.disabled = true;

    try {
      if (editId) {
        await api.put(`/admin/users/${editId}`, { name, email, role });
        showToast('User updated.', 'success');
      } else {
        await api.post('/admin/users', { name, email, role, password });
        showToast('User created.', 'success');
      }
      window.UI.modal.close('userModal');
      form.reset();
      document.getElementById('editUserId').value = '';
      await loadUsers();
    } catch (err) {
      showToast('Failed to save user: ' + err.message, 'error');
    } finally {
      saveBtn.disabled = false;
    }
  });
}

function setupResetPasswordForm() {
  const form = document.getElementById('resetPasswordForm');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const userId = document.getElementById('resetUserId').value;
    const newPassword = document.getElementById('newPasswordInput').value;

    try {
      await api.post(`/admin/users/${userId}/reset-password`, { password: newPassword });
      showToast('Password reset.', 'success');
      window.UI.modal.close('resetPasswordModal');
    } catch (err) {
      showToast('Failed to reset password: ' + err.message, 'error');
    }
  });
}
