-- Runs once, the first time the postgres container starts with an empty data volume.
-- One database per service; each service creates its own tables on startup.
CREATE DATABASE users_db;
CREATE DATABASE products_db;
CREATE DATABASE carts_db;
CREATE DATABASE orders_db;
CREATE DATABASE payments_db;
