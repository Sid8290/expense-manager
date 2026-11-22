'use strict';

// The login and registration pages. (api.js must be loaded first.)
//
// After a successful login or registration the server has set the session
// cookie; this script only moves on to the dashboard. Passwords are sent once,
// in the request body, and are never stored (not in localStorage, not in a variable
// that outlives the request).

const DASHBOARD_URL = '../index.html';

function showMessage(form, text, isError) {
  const message = form.querySelector('.form-message');
  message.textContent = text;
  message.className = 'form-message ' + (isError ? 'error' : 'success');
}

// Runs the request while the button is disabled, so a double click cannot send it twice.
async function submitForm(form, send) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  showMessage(form, '', false);

  try {
    await send();
    location.replace(DASHBOARD_URL);
  } catch (error) {
    showMessage(form, error.message || 'Something went wrong. Please try again.', true);
    button.disabled = false;
  }
}

function initLogin() {
  const form = document.getElementById('login-form');
  const notice = document.getElementById('auth-notice');

  const reasons = {
    expired: 'Your session has expired. Please log in again.',
    loggedout: 'You have been logged out.'
  };
  const reason = new URLSearchParams(location.search).get('reason');
  if (Object.hasOwn(reasons, reason)) {
    notice.textContent = reasons[reason];
    notice.hidden = false;
  }

  // Someone who is already logged in does not need this page.
  Api.me().then(() => location.replace(DASHBOARD_URL)).catch(() => {});

  form.addEventListener('submit', event => {
    event.preventDefault();
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;

    if (!email || !password) return showMessage(form, 'Enter your email and password.', true);
    submitForm(form, () => Api.login({ email, password }));
  });
}

function initRegister() {
  const form = document.getElementById('register-form');

  form.addEventListener('submit', event => {
    event.preventDefault();
    const name = document.getElementById('register-name').value.trim();
    const email = document.getElementById('register-email').value.trim();
    const password = document.getElementById('register-password').value;
    const confirmPassword = document.getElementById('register-confirm').value;

    if (!name || !email || !password) return showMessage(form, 'Fill in every field.', true);
    if (password !== confirmPassword) return showMessage(form, 'The two passwords do not match.', true);
    submitForm(form, () => Api.register({ name, email, password, confirmPassword }));
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const page = document.body.dataset.page;
  if (page === 'login') initLogin();
  if (page === 'register') initRegister();
});
