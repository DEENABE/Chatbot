/**
 * Additive SQLite migration for the Prompt Generator feature.
 * Stores per-user categories, reusable templates, generated prompt history,
 * and first-run seeding state with strict userId ownership scoping.
 */
export function migratePromptGenerator(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_user_meta (
      userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      seededAt TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS prompt_categories (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '#6366f1',
      isDefault INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_categories_userId ON prompt_categories(userId);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_prompt_categories_user_name
      ON prompt_categories(userId, lower(name));

    CREATE TABLE IF NOT EXISTS prompt_templates (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'chatgpt',
      category TEXT NOT NULL DEFAULT 'Writing',
      role TEXT NOT NULL DEFAULT '',
      task TEXT NOT NULL DEFAULT '',
      context TEXT NOT NULL DEFAULT '',
      constraints TEXT NOT NULL DEFAULT '',
      example TEXT NOT NULL DEFAULT '',
      outputFormat TEXT NOT NULL DEFAULT '',
      tone TEXT NOT NULL DEFAULT 'Professional',
      isDefault INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_templates_userId ON prompt_templates(userId);

    CREATE TABLE IF NOT EXISTS prompt_history (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform TEXT NOT NULL DEFAULT 'chatgpt',
      category TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      task TEXT NOT NULL DEFAULT '',
      context TEXT NOT NULL DEFAULT '',
      constraints TEXT NOT NULL DEFAULT '',
      example TEXT NOT NULL DEFAULT '',
      outputFormat TEXT NOT NULL DEFAULT '',
      tone TEXT NOT NULL DEFAULT 'Professional',
      attachmentsJson TEXT NOT NULL DEFAULT '[]',
      generatedPrompt TEXT NOT NULL,
      charCount INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_history_userId_created
      ON prompt_history(userId, createdAt DESC);

    UPDATE prompt_templates SET platform = 'chatgpt' WHERE lower(platform) = 'hal_gpt';
    UPDATE prompt_history SET platform = 'chatgpt' WHERE lower(platform) = 'hal_gpt';
  `);
}
