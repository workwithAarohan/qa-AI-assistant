package com.aegis.preparation;

import java.net.URI;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

/** Version 1 is declarative only: no scripts, arbitrary code, or absolute navigation. */
public final class PlanValidator {
    public static final int SCHEMA_VERSION=1;
    public record Step(String action,String selector,String value,String secretReference,Integer expectedResult) {}
    private static final Set<String> ACTIONS=Set.of("navigate","click","fill","select","press","assertText","assertVisible","assertUrl");
    private static final Set<String> ASSERTIONS=Set.of("assertText","assertVisible","assertUrl");
    private static final Pattern QUOTED=Pattern.compile("`([^`]+)`|\"([^\"]+)\"|(?<![A-Za-z0-9])'([^'\n]+)'");
    private static final Pattern ID=Pattern.compile("#[a-zA-Z][a-zA-Z0-9_-]*");
    private PlanValidator() {}
    private static ResponseStatusException bad(String message){return new ResponseStatusException(HttpStatus.BAD_REQUEST,message);}
    private static String trim(String value){return value==null?"":value.strip();}
    private static void path(String value){
        try{
            URI uri=URI.create(value);String decoded=uri.getPath();
            if(!value.startsWith("/")||value.startsWith("//")||uri.isAbsolute()||uri.getRawAuthority()!=null||value.contains("\\")||decoded==null||decoded.startsWith("//")||decoded.contains("\\")||value.chars().anyMatch(c->Character.isISOControl(c)))throw bad("Use a relative application path starting with a single /");
        }catch(IllegalArgumentException error){throw bad("Invalid application path");}
    }
    public static List<Step> validate(List<Step> input,List<String> expected,UUID organization){
        if(input==null||input.size()<2||input.size()>200)throw bad("Supply 2 to 200 steps");
        var steps=new ArrayList<Step>();var covered=new HashSet<Integer>();
        for(int index=0;index<input.size();index++){
            Step raw=input.get(index);if(raw==null||!ACTIONS.contains(Objects.toString(raw.action(),"")))throw bad("Unsupported step action");
            String action=raw.action(),selector=trim(raw.selector()),value=raw.value()==null?"":raw.value(),secret=trim(raw.secretReference());
            if(selector.length()>1000||value.length()>4000||secret.length()>2000)throw bad("Step field exceeds its length limit");
            if(index==0&&!action.equals("navigate"))throw bad("The first step must navigate to an application path");
            boolean url=Set.of("navigate","assertUrl").contains(action);
            if(url){path(value);if(!selector.isEmpty())throw bad("URL steps do not accept selectors");}
            else if(selector.isEmpty())throw bad("Choose a selector for each element action");
            if(Set.of("assertText","select").contains(action)&&value.isEmpty())throw bad("Text assertions and option selection require a value");
            if(action.equals("press")&&!value.equals("Enter"))throw bad("Press supports only Enter");
            if(Set.of("click","assertVisible").contains(action)&&!value.isEmpty())throw bad("This action does not accept a value");
            if(!secret.isEmpty()){
                if(!action.equals("fill")||!value.isEmpty()||!secret.matches("secret://"+organization+"/[A-Za-z0-9/_-]{1,128}"))throw bad("Only fill supports an organization-scoped secret reference, without a literal value");
            }
            Integer result=raw.expectedResult();
            if(ASSERTIONS.contains(action)){
                if(result==null||result<1||result>expected.size())throw bad("Link every assertion to an expected result");
                covered.add(result);
            }else if(result!=null)throw bad("Only assertions can cover expected results");
            steps.add(new Step(action,selector,value,secret,result));
        }
        for(int n=1;n<=expected.size();n++){
            if(!covered.contains(n))throw bad("Expected result "+n+" needs an assertion");
            String requirement=expected.get(n-1);var ids=new LinkedHashSet<String>();var idMatcher=ID.matcher(requirement);while(idMatcher.find())ids.add(idMatcher.group());
            int outcome=n;var assertions=steps.stream().filter(s->Objects.equals(s.expectedResult(),outcome)).toList();
            if(ids.size()==1&&assertions.stream().noneMatch(s->s.selector().equals(ids.iterator().next())))throw bad("Assert the documented selector for expected result "+n);
            var matcher=QUOTED.matcher(requirement);
            while(matcher.find()){
                String literal=matcher.group(1)!=null?matcher.group(1):matcher.group(2)!=null?matcher.group(2):matcher.group(3);
                if(literal.startsWith("#")||literal.startsWith("/"))continue;
                if(assertions.stream().noneMatch(s->s.action().equals("assertText")&&s.value().equals(literal)&&(ids.size()!=1||s.selector().equals(ids.iterator().next()))))throw bad("Expected result "+n+" requires its complete documented text; visibility or partial text is insufficient");
            }
        }
        return List.copyOf(steps);
    }
}
