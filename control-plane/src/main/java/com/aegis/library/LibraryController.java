package com.aegis.library;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/organizations/{org}/projects/{project}/applications/{app}/library")
public class LibraryController {
    public record DraftInput(LibraryService.Definition definition,UUID targetCaseId,Long baseVersion,Long revision,List<String> unresolvedDependencies) {}
    public record RevisionInput(long revision) {}
    public record ReviewInput(long revision,String definitionHash,String decision,String note) {}
    public record MappingInput(long revision,Map<String,UUID> mapping) {}
    private final LibraryService service;private final boolean local;
    public LibraryController(LibraryService service,Environment environment){this.service=service;local=environment.acceptsProfiles(Profiles.of("local"));}
    private AuthenticatedIdentity identity(Authentication auth){return AuthenticatedIdentity.from(auth,local);}
    @GetMapping List<LibraryService.Published> library(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app){return service.library(identity(auth),org,project,app);}
    @GetMapping("/capabilities") Map<String,Boolean> capabilities(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app){return service.capabilities(identity(auth),org,project,app);}
    @GetMapping("/cases/{id}/versions") List<LibraryService.Published> history(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id){return service.history(identity(auth),org,project,app,id);}
    @GetMapping("/drafts") List<LibraryService.Draft> drafts(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app){return service.drafts(identity(auth),org,project,app);}
    @PostMapping("/drafts") LibraryService.Draft create(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@RequestBody DraftInput input){return service.create(identity(auth),org,project,app,input.definition(),input.targetCaseId(),input.baseVersion(),input.unresolvedDependencies());}
    @PutMapping("/drafts/{id}") LibraryService.Draft edit(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id,@RequestBody DraftInput input){return service.edit(identity(auth),org,project,app,id,input.revision()==null?0:input.revision(),input.definition());}
    @PostMapping("/drafts/{id}/submit") LibraryService.Draft submit(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id,@RequestBody RevisionInput input){return service.submit(identity(auth),org,project,app,id,input.revision());}
    @PostMapping("/drafts/{id}/resolve-dependencies") LibraryService.Draft resolve(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id,@RequestBody MappingInput input){return service.resolve(identity(auth),org,project,app,id,input.revision(),input.mapping());}
    @PostMapping("/drafts/{id}/review") LibraryService.Review review(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id,@RequestBody ReviewInput input){return service.review(identity(auth),org,project,app,id,input.revision(),input.definitionHash(),input.decision(),input.note());}
    @GetMapping("/reviews") List<LibraryService.Review> reviews(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app){return service.reviews(identity(auth),org,project,app);}
}
