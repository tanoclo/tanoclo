/**
 * @file migrations/0036_add_oauth_consent_tokens.js
 * @brief Creates oauth_consent_tokens, which the OAuth consent flow and the hourly
 * token cleanup use but no schema file or migration ever created.
 *
 * Without it the web sign-in consent step fails (INSERT in api/routes/auth/oauth-flows.js)
 * and lib/db-auth.js logs "Token cleanup failed: Table 'tanoclo.oauth_consent_tokens'
 * doesn't exist" every hour. Tokens are 48 hex characters (24 random bytes) and live
 * five minutes.
 */

'use strict';

async function up(pool) {
    console.log('[Migration 0036] Creating oauth_consent_tokens...');
    await pool.execute(`
        CREATE TABLE IF NOT EXISTS \`oauth_consent_tokens\` (
            \`token\` varchar(128) NOT NULL,
            \`user_id\` varchar(36) NOT NULL,
            \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
            \`expires_at\` datetime NOT NULL,
            PRIMARY KEY (\`token\`),
            KEY \`idx_oauth_consent_tokens_expires_at\` (\`expires_at\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    console.log('[Migration 0036] Migration complete.');
}

async function down(pool) {
    await pool.execute('DROP TABLE IF EXISTS `oauth_consent_tokens`');
}

module.exports = { up, down };
