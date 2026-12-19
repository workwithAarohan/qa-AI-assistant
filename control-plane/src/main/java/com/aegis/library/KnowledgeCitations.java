package com.aegis.library;

import java.util.Set;
import java.util.regex.Pattern;

/** Only identifiers supplied in this request may survive as source references. */
public final class KnowledgeCitations {
  private KnowledgeCitations() {}
  private static final Pattern REFERENCE=Pattern.compile("\\[knowledge:([^\\]\\s]+)\\]");
  public static String validate(String message, Set<String> allowed) {
    return REFERENCE.matcher(message).replaceAll(match -> allowed.contains("knowledge:"+match.group(1)) ? java.util.regex.Matcher.quoteReplacement(match.group()) : "[source unavailable]");
  }
}
