-- Django-compatible hash for the public Playwright-only fixture password.
INSERT INTO auth_user ("id", "password", "last_login", "is_superuser", "username", "last_name", "email", "is_staff", "is_active", "date_joined", "first_name") VALUES
  (1, 'pbkdf2_sha256$1000000$uMc8ZjRwGzyb4ae7kYqL1t$YPpJNgMPmWMwpd7oc3NKqM6P4r4NicWRzL20gG6dXQU=', NULL, 0, 'e2e-operator', '', '', 0, 1, '__NOW__', '');
