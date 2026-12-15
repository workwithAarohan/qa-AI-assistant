package com.aegis.execution;
import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api/organizations/{org}/projects/{project}")
public class ExecutionController {
 public record Request(UUID planId,UUID environmentId,UUID requestKey){}
 private final ExecutionService service;private final boolean local;
 public ExecutionController(ExecutionService service,Environment environment){this.service=service;local=environment.acceptsProfiles(Profiles.of("local"));}
 @GetMapping("/applications/{app}/execution-environments") List<ExecutionService.Target> targets(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app){return service.targets(AuthenticatedIdentity.from(auth,local),org,project,app);}
 @GetMapping("/applications/{app}/runs") List<ExecutionService.Run> runs(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app){return service.runs(AuthenticatedIdentity.from(auth,local),org,project,app);}
 @PostMapping("/applications/{app}/runs") ExecutionService.Run request(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@RequestBody Request input){return service.request(AuthenticatedIdentity.from(auth,local),org,project,app,input.planId(),input.environmentId(),input.requestKey());}
 @PostMapping("/applications/{app}/runs/{id}/cancel") Map<String,Boolean> cancel(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id){return Map.of("changed",service.cancel(AuthenticatedIdentity.from(auth,local),org,project,app,id));}
 @DeleteMapping("/runner-credentials/{id}") Map<String,Boolean> revoke(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID id){return Map.of("changed",service.revoke(AuthenticatedIdentity.from(auth,local),org,project,id));}
 @PostMapping("/runner-pools/{pool}/credentials") ExecutionService.Credential credential(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID pool){return service.credential(AuthenticatedIdentity.from(auth,local),org,project,pool);}
}
