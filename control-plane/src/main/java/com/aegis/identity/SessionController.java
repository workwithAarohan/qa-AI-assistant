package com.aegis.identity;

import com.aegis.tenancy.TenantTransactions;
import java.util.UUID;
import org.springframework.core.env.Environment;
import org.springframework.core.env.Profiles;
import org.springframework.security.core.Authentication;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class SessionController {
    public record Session(UUID userId, String subject, String csrfHeaderName, String csrfToken) {}
    private final TenantTransactions tenants;
    private final boolean local;
    public SessionController(TenantTransactions tenants, Environment environment) {
        this.tenants = tenants; this.local = environment.acceptsProfiles(Profiles.of("local"));
    }
    @GetMapping("/api/session")
    Session session(Authentication authentication, CsrfToken csrf) {
        var identity = AuthenticatedIdentity.from(authentication, local);
        return tenants.identity(identity, user -> new Session(user, identity.subject(), csrf.getHeaderName(), csrf.getToken()));
    }
}
