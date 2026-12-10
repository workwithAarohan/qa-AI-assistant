package com.aegis.preparation;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.*;
import org.springframework.core.env.*;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/organizations/{org}/projects/{project}/applications/{app}/library/cases/{caseId}/plans")
public class PreparationController {
    public record PlanInput(long definitionVersion,String definitionHash,List<PlanValidator.Step> steps) {}
    public record ReviewInput(String planHash,String decision,String note) {}
    private final PreparationService service;private final boolean local;
    public PreparationController(PreparationService service,Environment environment){this.service=service;local=environment.acceptsProfiles(Profiles.of("local"));}
    @GetMapping List<PreparationService.Plan> plans(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID caseId){return service.plans(AuthenticatedIdentity.from(auth,local),org,project,app,caseId);}
    @PostMapping PreparationService.Plan propose(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID caseId,@RequestBody PlanInput input){return service.propose(AuthenticatedIdentity.from(auth,local),org,project,app,caseId,input.definitionVersion(),input.definitionHash(),input.steps());}
    @PostMapping("/{id}/review") PreparationService.Plan review(Authentication auth,@PathVariable UUID org,@PathVariable UUID project,@PathVariable UUID app,@PathVariable UUID caseId,@PathVariable UUID id,@RequestBody ReviewInput input){return service.review(AuthenticatedIdentity.from(auth,local),org,project,app,caseId,id,input.planHash(),input.decision(),input.note());}
}
