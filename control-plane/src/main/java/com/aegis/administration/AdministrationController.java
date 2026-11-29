package com.aegis.administration;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.http.HttpStatus;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/organizations/{org}")
public class AdministrationController {
    public record CreateInput(String name) {}
    public record NameInput(String name, long revision) {}
    private final AdministrationService service;
    private final boolean local;
    public AdministrationController(AdministrationService service, Environment environment) {
        this.service=service; local=environment.acceptsProfiles(Profiles.of("local"));
    }
    private AuthenticatedIdentity identity(Authentication auth) { return AuthenticatedIdentity.from(auth,local); }
    @GetMapping("/administration") Map<String,Boolean> capabilities(Authentication auth,@PathVariable UUID org) {
        return Map.of("canAdminister",service.canAdmin(identity(auth),org));
    }
    @GetMapping("/projects/{project}/administration")
    Map<String,Boolean> projectCapabilities(Authentication auth,@PathVariable UUID org,@PathVariable UUID project) {
        return Map.of("canAdminister",service.canAdminProject(identity(auth),org,project));
    }
    @PostMapping("/projects") @ResponseStatus(HttpStatus.CREATED)
    AdministrationService.Resource create(Authentication auth,@PathVariable UUID org,@RequestBody CreateInput input) {
        return service.createProject(identity(auth),org,input.name());
    }
    @PatchMapping AdministrationService.Resource renameOrganization(Authentication auth,@PathVariable UUID org,@RequestBody NameInput input) {
        return service.rename(identity(auth),org,null,input.name(),input.revision());
    }
    @PatchMapping("/projects/{project}") AdministrationService.Resource renameProject(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@RequestBody NameInput input) {
        return service.rename(identity(auth),org,project,input.name(),input.revision());
    }
    @GetMapping("/audit-events") List<AdministrationService.AuditEvent> audit(Authentication auth,@PathVariable UUID org) {
        return service.audit(identity(auth),org);
    }
}
