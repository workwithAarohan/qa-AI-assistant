package com.aegis.configuration;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.core.env.Environment;
import org.springframework.core.env.Profiles;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.core.userdetails.User;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.provisioning.InMemoryUserDetailsManager;
import org.springframework.security.crypto.factory.PasswordEncoderFactories;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.LoginUrlAuthenticationEntryPoint;
import org.springframework.security.web.util.matcher.RequestMatcher;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;

@Configuration
public class SecurityConfiguration {
    @Bean
    @org.springframework.core.annotation.Order(1)
    SecurityFilterChain runnerSecurity(HttpSecurity http) throws Exception {
        return http.securityMatcher("/internal/runner/**")
            .csrf(csrf->csrf.disable())
            .sessionManagement(session->session.sessionCreationPolicy(org.springframework.security.config.http.SessionCreationPolicy.STATELESS))
            .requestCache(cache->cache.disable())
            .authorizeHttpRequests(access->access.anyRequest().permitAll()).build();
    }
    @Bean
    @org.springframework.core.annotation.Order(2)
    SecurityFilterChain security(HttpSecurity http, Environment environment, ObjectProvider<ClientRegistrationRepository> clients) throws Exception {
        boolean local = environment.acceptsProfiles(Profiles.of("local"));
        boolean oidc = environment.acceptsProfiles(Profiles.of("oidc"));
        if (local == oidc) throw new IllegalStateException("Select exactly one authentication profile: local or oidc");
        RequestMatcher api = request -> request.getRequestURI().startsWith("/api/");
        http.authorizeHttpRequests(authorize -> authorize
                .requestMatchers("/actuator/health", "/error").permitAll()
                .anyRequest().authenticated())
            .exceptionHandling(errors -> errors.defaultAuthenticationEntryPointFor(
                (request, response, error) -> response.sendError(401), api))
            .requestCache(cache -> cache.disable())
            .logout(logout -> logout.logoutSuccessHandler((request, response, authentication) -> response.setStatus(204)).invalidateHttpSession(true).deleteCookies("JSESSIONID"));
        // Keep default CSRF protection. /api/session exposes its masked token to the SPA.
        if (local) http.formLogin(form -> form.defaultSuccessUrl("/", true));
        else http.exceptionHandling(errors -> errors.defaultAuthenticationEntryPointFor(
                new LoginUrlAuthenticationEntryPoint("/oauth2/authorization/aegis"), request -> !api.matches(request)))
            .oauth2Login(login -> login
            // AEGIS has one provider: start its flow without the generated provider chooser.
            .loginPage("/oauth2/authorization/aegis")
            .authorizationEndpoint(endpoint -> endpoint.authorizationRequestResolver(
                new AppearanceAuthorizationRequestResolver(clients.getObject())))
            .defaultSuccessUrl("/", true)
            // Retrying the authorization endpoint on callback failure would create a redirect loop.
            .failureHandler((request, response, error) -> response.sendError(401, "Sign-in failed. Return to AEGIS and try again.")));
        return http.build();
    }

    @Bean
    @org.springframework.context.annotation.Profile("local")
    UserDetailsService localUsers(Environment environment) {
        String password = environment.getRequiredProperty("AEGIS_LOCAL_PASSWORD");
        if (password.length() < 12) throw new IllegalArgumentException("AEGIS_LOCAL_PASSWORD needs at least 12 characters");
        String encoded = PasswordEncoderFactories.createDelegatingPasswordEncoder().encode(password);
        return new InMemoryUserDetailsManager(
                User.withUsername("alice").password(encoded).roles("LOCAL").build(),
                User.withUsername("bob").password(encoded).roles("LOCAL").build());
    }
}
