package com.aegis.library;
import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping("/api/organizations/{org}/projects/{project}/applications/{app}/design-chat")
public class DesignChatController {
 public record CreateInput(String title,boolean example){}
 public record MessageInput(long revision,String message){}
 public record SaveInput(long revision,LibraryService.Definition definition){}
 private final DesignChatService service;private final boolean local;
 public DesignChatController(DesignChatService service,Environment env){this.service=service;this.local=env.acceptsProfiles(Profiles.of("local"));}
 private AuthenticatedIdentity identity(Authentication auth){return AuthenticatedIdentity.from(auth,local);}
 @GetMapping("/capabilities") Map<String,Object> capabilities(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app){return service.capabilities(identity(auth),org,project,app);}
 @GetMapping("/sessions") List<DesignChatService.Summary> list(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app){return service.list(identity(auth),org,project,app);}
 @PostMapping("/sessions") DesignChatService.Conversation create(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@RequestBody CreateInput input){return service.create(identity(auth),org,project,app,input.title(),input.example());}
 @GetMapping("/sessions/{id}") DesignChatService.Conversation get(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id){return service.get(identity(auth),org,project,app,id);}
 @PostMapping("/sessions/{id}/messages") DesignChatService.Conversation send(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id,@RequestBody MessageInput input){return service.send(identity(auth),org,project,app,id,input.revision(),input.message());}
 @PostMapping("/sessions/{id}/proposals/{proposal}/save") DesignChatService.Conversation save(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID id,@PathVariable UUID proposal,@RequestBody SaveInput input){return service.save(identity(auth),org,project,app,id,proposal,input.revision(),input.definition());}
}
