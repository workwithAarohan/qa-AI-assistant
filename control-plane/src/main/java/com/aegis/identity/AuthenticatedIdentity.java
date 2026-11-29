package com.aegis.identity;

import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.userdetails.UserDetails;

public record AuthenticatedIdentity(String issuer, String subject) {
    public static AuthenticatedIdentity from(Authentication authentication, boolean localLogin) {
        if (authentication == null || !authentication.isAuthenticated()) {
            throw new AccessDeniedException("Authentication required");
        }
        if (authentication.getPrincipal() instanceof OidcUser user) {
            return new AuthenticatedIdentity(user.getIssuer().toString(), user.getSubject());
        }
        if (localLogin && authentication.getPrincipal() instanceof UserDetails user) {
            return new AuthenticatedIdentity("local", user.getUsername());
        }
        throw new AccessDeniedException("Unsupported authenticated identity");
    }
}
