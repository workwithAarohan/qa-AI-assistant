package com.aegis.administration;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/organizations/{organization}/access")
public class AccessManagementController {
    public record TeamInput(String name) {}
    public record GrantInput(UUID projectId, UUID userId, UUID teamId, String role) {}
    private final AccessManagementService service; private final boolean local;
    public AccessManagementController(AccessManagementService service,Environment environment) {
        this.service=service;local=environment.acceptsProfiles(Profiles.of("local"));
    }
    private AuthenticatedIdentity identity(Authentication auth) {return AuthenticatedIdentity.from(auth,local);}
    @GetMapping(produces="application/json") String directory(Authentication auth,@PathVariable UUID organization) {return service.directory(identity(auth),organization);}
    @PostMapping("/teams") @ResponseStatus(org.springframework.http.HttpStatus.CREATED)
    AdministrationService.Resource team(Authentication auth,@PathVariable UUID organization,@RequestBody TeamInput input) {return service.createTeam(identity(auth),organization,input.name());}
    @PutMapping("/teams/{team}/members/{person}") Map<String,Boolean> add(Authentication auth,@PathVariable UUID organization,@PathVariable UUID team,@PathVariable UUID person) {
        return Map.of("changed",service.membership(identity(auth),organization,team,person,true));
    }
    @DeleteMapping("/teams/{team}/members/{person}") Map<String,Boolean> remove(Authentication auth,@PathVariable UUID organization,@PathVariable UUID team,@PathVariable UUID person) {
        return Map.of("changed",service.membership(identity(auth),organization,team,person,false));
    }
    @PostMapping("/project-roles") Map<String,Boolean> grant(Authentication auth,@PathVariable UUID organization,@RequestBody GrantInput input) {
        if(input.projectId()==null) throw new org.springframework.web.server.ResponseStatusException(org.springframework.http.HttpStatus.BAD_REQUEST,"Project required");
        return Map.of("changed",service.grant(identity(auth),organization,input.projectId(),input.userId(),input.teamId(),input.role()));
    }
    @DeleteMapping("/project-roles/{binding}") Map<String,Boolean> revoke(Authentication auth,@PathVariable UUID organization,@PathVariable UUID binding) {return Map.of("changed",service.revoke(identity(auth),organization,binding));}
}
