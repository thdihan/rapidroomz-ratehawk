-- Run as a MySQL admin (adjust environment suffix). Least privilege: no access to Core's schema.
CREATE DATABASE IF NOT EXISTS rapidroomz_supplier_sandbox CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER IF NOT EXISTS 'rr_supplier_sandbox'@'localhost' IDENTIFIED BY '__SECRET__';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
  ON rapidroomz_supplier_sandbox.* TO 'rr_supplier_sandbox'@'localhost';
FLUSH PRIVILEGES;
