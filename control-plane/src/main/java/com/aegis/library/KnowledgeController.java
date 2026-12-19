package com.aegis.library;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/organizations/{org}/projects/{project}/applications/{app}/knowledge")
public class KnowledgeController {
  @PostMapping("/{id}/reject") KnowledgeService.Document reject(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id) { return service.transition(AuthenticatedIdentity.from(auth,local),org,project,app,id,"reject"); }
  public record RevisionInput(long version,String content,String sourceReference) {}
  @PostMapping("/{id}/versions") KnowledgeService.Document revise(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id,@RequestBody RevisionInput input) {
    return service.revise(AuthenticatedIdentity.from(auth,local),org,project,app,id,input.version(),input.content(),input.sourceReference());
  }
  public record CreateInput(String title,String documentType,String content,String sourceReference) {}
  private final KnowledgeService service; private final boolean local;
  public KnowledgeController(KnowledgeService service, Environment environment) { this.service=service; local=environment.acceptsProfiles(Profiles.of("local")); }
  @GetMapping List<KnowledgeService.Document> list(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app) {
    return service.list(AuthenticatedIdentity.from(auth,local),org,project,app);
  }
  @PostMapping KnowledgeService.Document create(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@RequestBody CreateInput input) {
    return service.create(AuthenticatedIdentity.from(auth,local),org,project,app,new KnowledgeService.CreateInput(input.title(),input.documentType(),input.content(),input.sourceReference()));
  }
  @PostMapping("/{id}/submit") KnowledgeService.Document submit(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id) { return service.transition(AuthenticatedIdentity.from(auth,local),org,project,app,id,"submit"); }
  @PostMapping("/{id}/approve") KnowledgeService.Document approve(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id) { return service.transition(AuthenticatedIdentity.from(auth,local),org,project,app,id,"approve"); }
  @PostMapping("/{id}/archive") KnowledgeService.Document archive(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id) { return service.transition(AuthenticatedIdentity.from(auth,local),org,project,app,id,"archive"); }
  @GetMapping("/{id}/versions") List<KnowledgeService.Version> versions(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id) { return service.versions(AuthenticatedIdentity.from(auth,local),org,project,app,id); }
  @PostMapping("/retrieve") List<KnowledgeService.Retrieval> retrieve(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@RequestBody KnowledgeService.RetrieveInput input) { return service.retrieve(AuthenticatedIdentity.from(auth,local),org,project,app,input); }
}
