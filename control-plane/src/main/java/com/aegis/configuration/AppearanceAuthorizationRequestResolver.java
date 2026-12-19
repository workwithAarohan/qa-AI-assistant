package com.aegis.configuration;

import jakarta.servlet.http.HttpServletRequest;
import java.util.Set;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.security.oauth2.client.web.DefaultOAuth2AuthorizationRequestResolver;
import org.springframework.security.oauth2.client.web.OAuth2AuthorizationRequestResolver;
import org.springframework.security.oauth2.core.endpoint.OAuth2AuthorizationRequest;

/** Carries a non-sensitive presentation preference using the standard OIDC resolver. */
final class AppearanceAuthorizationRequestResolver implements OAuth2AuthorizationRequestResolver {
    private final DefaultOAuth2AuthorizationRequestResolver delegate;
    private static final Set<String> MODES = Set.of("light", "dark", "system");

    AppearanceAuthorizationRequestResolver(ClientRegistrationRepository clients) {
        delegate = new DefaultOAuth2AuthorizationRequestResolver(clients, "/oauth2/authorization");
    }

    @Override public OAuth2AuthorizationRequest resolve(HttpServletRequest request) {
        return appearance(request, delegate.resolve(request));
    }

    @Override public OAuth2AuthorizationRequest resolve(HttpServletRequest request, String registrationId) {
        return appearance(request, delegate.resolve(request, registrationId));
    }

    private OAuth2AuthorizationRequest appearance(HttpServletRequest request, OAuth2AuthorizationRequest authorization) {
        if (authorization == null || request.getCookies() == null) return authorization;
        for (var cookie : request.getCookies()) {
            if (cookie.getName().equals("aegis_appearance") && MODES.contains(cookie.getValue())) {
                return OAuth2AuthorizationRequest.from(authorization)
                    .additionalParameters(params -> params.put("aegis_theme", cookie.getValue())).build();
            }
        }
        return authorization;
    }
}
