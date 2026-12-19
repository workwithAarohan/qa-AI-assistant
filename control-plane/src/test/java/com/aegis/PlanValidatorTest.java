package com.aegis;

import com.aegis.preparation.PlanValidator;
import java.util.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;

class PlanValidatorTest {
    private final UUID org=UUID.fromString("00000000-0000-0000-0000-000000000011");
    private PlanValidator.Step step(String action,String selector,String value,Integer result){return new PlanValidator.Step(action,selector,value,null,result);}
    private List<PlanValidator.Step> plan(PlanValidator.Step assertion){return List.of(step("navigate","","/login",null),assertion);}
    @Test void requiresEveryOutcomeAndRejectsActionsWithoutAssertions(){
        assertThatThrownBy(()->PlanValidator.validate(plan(step("click","#submit","",null)),List.of("Welcome"),org)).hasMessageContaining("needs an assertion");
        assertThatThrownBy(()->PlanValidator.validate(plan(step("assertVisible","#welcome","",1)),List.of("Welcome","Error"),org)).hasMessageContaining("result 2");
    }
    @Test void rejectsWeakenedTextAssertionsAndMismatchedSelectors(){
        var expected=List.of("#welcome displays \"Welcome, Alice\"");
        for(var assertion:List.of(step("assertVisible","#welcome","",1),step("assertText","#welcome","Welcome",1),step("assertText","#other","Welcome, Alice",1)))
            assertThatThrownBy(()->PlanValidator.validate(plan(assertion),expected,org)).isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThat(PlanValidator.validate(plan(step("assertText","#welcome","Welcome, Alice",1)),expected,org)).hasSize(2);
    }
    @Test void preservesLiteralWhitespaceInExactTextAndFillValues(){
        assertThat(PlanValidator.validate(plan(step("assertText","#welcome"," Welcome ",1)),List.of("#welcome displays \" Welcome \""),org).getLast().value()).isEqualTo(" Welcome ");
    }
    @Test void singleQuotedTextAlsoRequiresACompleteTextAssertion(){
        assertThatThrownBy(()->PlanValidator.validate(plan(step("assertVisible","#welcome","",1)),List.of("#welcome displays 'Welcome, Alice'"),org)).hasMessageContaining("complete documented text");
    }
    @Test void supportsMultipleLiteralAssertionsForOneOutcome(){
        var steps=new ArrayList<>(plan(step("assertText","#message","Welcome",1)));steps.add(step("assertText","#message","Account ready",1));
        assertThat(PlanValidator.validate(steps,List.of("#message displays \"Welcome\" and \"Account ready\""),org)).hasSize(3);
    }
    @Test void rejectsNavigationOutsideTheApplicationAndExecutableActions(){
        for(String path:List.of("https://evil.test","//evil.test","/%2f%2fevil.test","/\\evil.test","javascript:alert(1)")){
            var steps=List.of(step("navigate","",path,null),step("assertVisible","#ok","",1));
            assertThatThrownBy(()->PlanValidator.validate(steps,List.of("Visible"),org)).isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        }
        assertThatThrownBy(()->PlanValidator.validate(plan(step("evaluate","","alert(1)",1)),List.of("Visible"),org)).hasMessageContaining("Unsupported");
    }
    @Test void keepsSecretsAsOrganizationScopedReferences(){
        var steps=new ArrayList<>(plan(step("assertVisible","#ok","",1)));
        steps.add(1,new PlanValidator.Step("fill","#password","","secret://"+org+"/test-user/password",null));
        assertThat(PlanValidator.validate(steps,List.of("Visible"),org)).hasSize(3);
        steps.set(1,new PlanValidator.Step("fill","#password","literal","secret://"+org+"/test-user/password",null));
        assertThatThrownBy(()->PlanValidator.validate(steps,List.of("Visible"),org)).hasMessageContaining("secret reference");
        steps.set(1,new PlanValidator.Step("fill","#password","","secret://00000000-0000-0000-0000-000000000012/password",null));
        assertThatThrownBy(()->PlanValidator.validate(steps,List.of("Visible"),org)).hasMessageContaining("secret reference");
    }
    @Test void supportsEnterWithoutAllowingOtherKeyboardCommands(){
        var steps=new ArrayList<>(plan(step("assertVisible",".todo-list","",1)));
        steps.add(1,step("press",".new-todo","Enter",null));
        assertThat(PlanValidator.validate(steps,List.of("Task list is visible"),org)).hasSize(3);
        for(String key:List.of("", "Escape", "Control+L", "Enter;alert(1)")){
            steps.set(1,step("press",".new-todo",key,null));
            assertThatThrownBy(()->PlanValidator.validate(steps,List.of("Task list is visible"),org)).hasMessageContaining("only Enter");
        }
    }
}
