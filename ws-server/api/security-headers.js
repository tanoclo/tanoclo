/**
 * @file api/security-headers.js
 * @brief Helmet security headers that respect whether the request arrived over HTTPS.
 *
 * Behind the HTTPS reverse proxy the full set applies, including HSTS and the CSP
 * directive upgrade-insecure-requests. On the plain-HTTP LAN listener both are left
 * out: upgrade-insecure-requests makes the browser fetch every asset from https:// on
 * the same port, which has no TLS, so the web app fails with ERR_SSL_PROTOCOL_ERROR.
 * HSTS over plain HTTP is ignored by browsers anyway (RFC 6797 section 8.1).
 *
 * req.secure is true for direct TLS and for X-Forwarded-Proto: https from a trusted
 * proxy (app 'trust proxy' setting).
 */
'use strict';

/**
 * @param {Function} helmet The helmet module.
 * @param {object} cspDirectives CSP directives for HTTPS requests.
 * @returns {Function} Express middleware.
 */
function securityHeaders(helmet, cspDirectives) {
    const overHttps = helmet({ contentSecurityPolicy: { directives: cspDirectives } });
    const overHttp = helmet({
        contentSecurityPolicy: { directives: { ...cspDirectives, 'upgrade-insecure-requests': null } },
        strictTransportSecurity: false,
    });
    return function securityHeadersMiddleware(req, res, next) {
        return (req.secure ? overHttps : overHttp)(req, res, next);
    };
}

module.exports = { securityHeaders };
