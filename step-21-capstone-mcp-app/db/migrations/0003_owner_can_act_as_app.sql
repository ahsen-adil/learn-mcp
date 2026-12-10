-- Lets the migration owner act as the app role (SET ROLE stockroom_app), so the seed script
-- and the test setup write through exactly the same row-level-security path as the Worker.
-- The app role gains nothing from this: membership goes from owner to app, not the reverse.
GRANT stockroom_app TO CURRENT_USER;
