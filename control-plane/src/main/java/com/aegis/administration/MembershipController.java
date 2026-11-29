package com.aegis.administration;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.*;

@RestController
public class MembershipController {
    public record InviteInput(String email) {}
    public record RoleInput(String expectedRole,String role) {}
    public record AcceptInput(String token) {
        @Override public String toString() {return "AcceptInput[token=REDACTED]";}
    }
    public record InviteSession(String email,String csrfHeaderName,String csrfToken) {}
    private final MembershipService service; private final boolean local;
    public MembershipController(MembershipService service,Environment environment) {
        this.service=service;local=environment.acceptsProfiles(Profiles.of("local"));
    }
    private AuthenticatedIdentity identity(Authentication auth) {return AuthenticatedIdentity.from(auth,local);}
    private OidcUser verified(Authentication auth) {
        if(!(auth.getPrincipal() instanceof OidcUser user) || !Boolean.TRUE.equals(user.getEmailVerified()) || user.getEmail()==null)
            throw new AccessDeniedException("Sign in with an SSO account with a verified email address");
        return user;
    }
    @GetMapping(value="/api/organizations/{organization}/membership-management",produces="application/json")
    String directory(Authentication auth,@PathVariable UUID organization) {return service.directory(identity(auth),organization);}
    @PostMapping("/api/organizations/{organization}/invitations")
    MembershipService.Invitation invite(Authentication auth,@PathVariable UUID organization,@RequestBody InviteInput input) {return service.invite(identity(auth),organization,input.email());}
    @DeleteMapping("/api/organizations/{organization}/invitations/{invitation}")
    Map<String,Boolean> revoke(Authentication auth,@PathVariable UUID organization,@PathVariable UUID invitation) {return Map.of("changed",service.revoke(identity(auth),organization,invitation));}
    @PatchMapping("/api/organizations/{organization}/members/{person}/role")
    void role(Authentication auth,@PathVariable UUID organization,@PathVariable UUID person,@RequestBody RoleInput input) {service.role(identity(auth),organization,person,input.expectedRole(),input.role());}
    @GetMapping("/api/invitations/session")
    InviteSession session(Authentication auth,CsrfToken csrf) {
        var user=verified(auth);return new InviteSession(MembershipService.email(user.getEmail()),csrf.getHeaderName(),csrf.getToken());
    }
    @PostMapping("/api/invitations/accept")
    Map<String,UUID> accept(Authentication auth,@RequestBody AcceptInput input) {
        var user=verified(auth);
        return Map.of("organizationId",service.accept(identity(auth),user.getEmail(),user.getFullName(),input.token()));
    }
}
