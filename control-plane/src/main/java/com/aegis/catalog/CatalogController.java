package com.aegis.catalog;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.List;
import java.util.UUID;
import org.springframework.core.env.Environment;
import org.springframework.core.env.Profiles;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/organizations")
public class CatalogController {
    private final CatalogService catalog;
    private final boolean local;
    public CatalogController(CatalogService catalog, Environment environment) {
        this.catalog = catalog; this.local = environment.acceptsProfiles(Profiles.of("local"));
    }
    @GetMapping
    List<CatalogService.NamedResource> organizations(Authentication authentication) {
        return catalog.organizations(AuthenticatedIdentity.from(authentication, local));
    }
    @GetMapping("/{organization}/projects")
    List<CatalogService.NamedResource> projects(Authentication authentication, @PathVariable UUID organization) {
        return catalog.projects(AuthenticatedIdentity.from(authentication, local), organization);
    }
    @GetMapping("/{organization}/projects/{project}/applications")
    List<CatalogService.NamedResource> applications(Authentication authentication, @PathVariable UUID organization, @PathVariable UUID project) {
        return catalog.applications(AuthenticatedIdentity.from(authentication, local), organization, project);
    }
    @GetMapping("/{organization}/projects/{project}/applications/{application}/environments")
    List<CatalogService.EnvironmentResource> environments(Authentication authentication, @PathVariable UUID organization,
            @PathVariable UUID project, @PathVariable UUID application) {
        return catalog.environments(AuthenticatedIdentity.from(authentication, local), organization, project, application);
    }
}
