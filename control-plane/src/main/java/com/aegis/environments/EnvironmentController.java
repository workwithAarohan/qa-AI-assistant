package com.aegis.environments;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/organizations/{org}/projects/{project}")
public class EnvironmentController {
    public record ApplicationInput(String name,Long revision) {}
    public record PoolInput(String name,String mode) {}
    public record EnvironmentInput(String name,String classification,Long revision,EnvironmentService.Configuration configuration) {}
    public record GrantInput(UUID userId,UUID teamId,String permission) {}
    private final EnvironmentService service;private final boolean local;
    public EnvironmentController(EnvironmentService service,org.springframework.core.env.Environment environment){this.service=service;local=environment.acceptsProfiles(Profiles.of("local"));}
    private AuthenticatedIdentity identity(Authentication auth){return AuthenticatedIdentity.from(auth,local);}
    @PostMapping("/applications") EnvironmentService.Resource createApplication(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@RequestBody ApplicationInput input){return service.application(identity(auth),org,project,null,input.name(),0);}
    @PatchMapping("/applications/{app}") EnvironmentService.Resource updateApplication(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@RequestBody ApplicationInput input){return service.application(identity(auth),org,project,app,input.name(),input.revision()==null?0:input.revision());}
    @GetMapping("/runner-pools") List<EnvironmentService.Pool> pools(Authentication auth,@PathVariable UUID org,@PathVariable UUID project){return service.pools(identity(auth),org,project);}
    @PostMapping("/runner-pools") EnvironmentService.Pool pool(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@RequestBody PoolInput input){return service.pool(identity(auth),org,project,input.name(),input.mode());}
    @GetMapping(value="/environment-subjects",produces="application/json") String subjects(Authentication auth,@PathVariable UUID org,@PathVariable UUID project){return service.subjects(identity(auth),org,project);}
    @PostMapping("/applications/{app}/environments") EnvironmentService.Environment create(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@RequestBody EnvironmentInput input){return service.save(identity(auth),org,project,app,null,input.name(),input.classification(),0,input.configuration());}
    @GetMapping("/applications/{app}/environments/{env}/settings") EnvironmentService.Settings settings(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID env){return service.settings(identity(auth),org,project,app,env);}
    @PutMapping("/applications/{app}/environments/{env}/settings") EnvironmentService.Environment save(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID env,@RequestBody EnvironmentInput input){return service.save(identity(auth),org,project,app,env,input.name(),input.classification(),input.revision()==null?0:input.revision(),input.configuration());}
    @GetMapping(value="/applications/{app}/environments/{env}/grants",produces="application/json") String grants(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID env){return service.grants(identity(auth),org,project,app,env);}
    @PostMapping("/applications/{app}/environments/{env}/grants") Map<String,Boolean> grant(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID env,@RequestBody GrantInput input){return Map.of("changed",service.grant(identity(auth),org,project,app,env,input.userId(),input.teamId(),input.permission()));}
    @DeleteMapping("/applications/{app}/environments/{env}/grants/{grant}") Map<String,Boolean> revoke(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID env,@PathVariable UUID grant){return Map.of("changed",service.revoke(identity(auth),org,project,app,env,grant));}
}
