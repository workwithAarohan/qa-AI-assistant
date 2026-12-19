package com.aegis;
import com.aegis.library.DesignChatProvider;
import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.web.server.ResponseStatusException;
import static org.assertj.core.api.Assertions.*;
class OllamaProviderTest {
 @Test void acceptsStructuredReplyAndRejectsProviderFailure() throws Exception {
  var server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
  var status=new java.util.concurrent.atomic.AtomicInteger(200);
  server.createContext("/api/chat",exchange->{
   exchange.getRequestBody().readAllBytes();
   byte[] body="{\"done\":true,\"message\":{\"content\":\"{\\\"message\\\":\\\"Need approved requirements\\\",\\\"proposals\\\":[]}\"}}".getBytes(StandardCharsets.UTF_8);
   exchange.sendResponseHeaders(status.get(),body.length);exchange.getResponseBody().write(body);exchange.close();
  });server.start();
  try{
   var env=new MockEnvironment().withProperty("aegis.ai.mode","ollama").withProperty("aegis.ai.model","fixture").withProperty("aegis.ai.base-url","http://127.0.0.1:"+server.getAddress().getPort());
   var provider=new DesignChatProvider(env);
   assertThat(provider.reply("ollama","Checkout",List.of(),"Help").proposals()).isEmpty();
   status.set(503);
   assertThatThrownBy(()->provider.reply("ollama","Checkout",List.of(),"Help")).isInstanceOf(ResponseStatusException.class);
  }finally{server.stop(0);}
 }
}
