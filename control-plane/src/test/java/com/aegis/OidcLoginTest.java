package com.aegis;

import com.aegis.configuration.SecurityConfiguration;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.security.oauth2.client.registration.ClientRegistration;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.security.oauth2.client.registration.InMemoryClientRegistrationRepository;
import org.springframework.security.oauth2.core.AuthorizationGrantType;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.ContextConfiguration;
import org.springframework.test.context.junit.jupiter.SpringExtension;
import org.springframework.test.context.web.WebAppConfiguration;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import jakarta.servlet.http.Cookie;
import org.springframework.web.context.WebApplicationContext;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.setup.SecurityMockMvcConfigurers.springSecurity;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@ExtendWith(SpringExtension.class)
@WebAppConfiguration
@ContextConfiguration(classes = OidcLoginTest.Config.class)
@ActiveProfiles("oidc")
class OidcLoginTest {
    @Configuration
    @EnableWebSecurity
    @EnableWebMvc
    @Import(SecurityConfiguration.class)
    static class Config {
        @Bean
        ClientRegistrationRepository clients() {
            return new InMemoryClientRegistrationRepository(ClientRegistration.withRegistrationId("aegis")
                .clientId("aegis-workspace").clientSecret("test-only")
                .authorizationGrantType(AuthorizationGrantType.AUTHORIZATION_CODE)
                .redirectUri("{baseUrl}/login/oauth2/code/{registrationId}")
                .scope("openid", "profile")
                .authorizationUri("https://sso.example.test/authorize")
                .tokenUri("https://sso.example.test/token")
                .jwkSetUri("https://sso.example.test/jwks").build());
        }
    }

    @Autowired WebApplicationContext context;
    MockMvc mvc;

    @BeforeEach void setup() {
        mvc = MockMvcBuilders.webAppContextSetup(context).apply(springSecurity()).build();
    }

    @Test void loginSkipsTheProviderChooser() throws Exception {
        mvc.perform(get("/login").accept("text/html"))
            .andExpect(status().isFound())
            .andExpect(redirectedUrl("/oauth2/authorization/aegis"));
        mvc.perform(get("/login"))
            .andExpect(status().isFound())
            .andExpect(redirectedUrl("/oauth2/authorization/aegis"));
    }

    @Test void authorizationStillStartsWithStateAndTheExistingCallback() throws Exception {
        var result = mvc.perform(get("/oauth2/authorization/aegis"))
            .andExpect(status().isFound()).andReturn();
        assertThat(result.getResponse().getRedirectedUrl())
            .startsWith("https://sso.example.test/authorize?")
            .contains("response_type=code", "state=", "redirect_uri=http://localhost/login/oauth2/code/aegis");
        assertThat(result.getRequest().getSession(false)).isNotNull();
    }

    @Test void anonymousApiStillReturns401() throws Exception {
        mvc.perform(get("/api/session")).andExpect(status().isUnauthorized());
    }

    @Test void appearanceHintDoesNotChangeTheOidcCallbackOrState() throws Exception {
        for (String mode : new String[] {"light", "dark", "system"}) {
            var result = mvc.perform(get("/oauth2/authorization/aegis").cookie(new Cookie("aegis_appearance", mode)))
                .andExpect(status().isFound()).andReturn();
            assertThat(result.getResponse().getRedirectedUrl())
                .contains("aegis_theme=" + mode, "state=", "redirect_uri=http://localhost/login/oauth2/code/aegis");
        }
        var invalid = mvc.perform(get("/oauth2/authorization/aegis")
            .cookie(new Cookie("aegis_appearance", "unexpected"))).andReturn();
        assertThat(invalid.getResponse().getRedirectedUrl()).doesNotContain("aegis_theme");
    }

    @Test void failedCallbackDoesNotRestartLoginInALoop() throws Exception {
        mvc.perform(get("/login/oauth2/code/aegis").param("error", "access_denied").param("state", "missing-session"))
            .andExpect(status().isUnauthorized());
    }
}
