package com.aegis.execution;
import java.util.*;
import org.springframework.dao.DataAccessException;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
@RestController
@RequestMapping("/internal/runner")
public class RunnerController {
 private final ExecutionService service;
 public RunnerController(ExecutionService service){this.service=service;}
 private String token(String header){if(header==null||!header.startsWith("Bearer "))throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);return header.substring(7);}
 @PostMapping(value="/claim",produces="application/json") ResponseEntity<String> claim(@RequestHeader(value="Authorization",required=false) String header){try{String job=service.claim(token(header));return job==null?ResponseEntity.noContent().build():ResponseEntity.ok(job);}catch(DataAccessException invalid){throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);}}
 @PostMapping("/{id}/{lease}/alive") Map<String,Boolean> alive(@RequestHeader(value="Authorization",required=false) String header,@PathVariable UUID id,@PathVariable UUID lease){return Map.of("alive",service.alive(token(header),id,lease));}
 @PostMapping("/{id}/{lease}/finish") Map<String,Boolean> finish(@RequestHeader(value="Authorization",required=false) String header,@PathVariable UUID id,@PathVariable UUID lease,@RequestBody String result){try{if(!service.finish(token(header),id,lease,result))throw new ResponseStatusException(HttpStatus.CONFLICT);return Map.of("saved",true);}catch(DataAccessException invalid){throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);}}
}
