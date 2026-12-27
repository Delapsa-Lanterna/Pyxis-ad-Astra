package com.delapsalanterna.pyxis.javaanalysis;

import static org.junit.jupiter.api.Assertions.*;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class HostResourcesTest {
  @ParameterizedTest
  @ValueSource(strings = {"/plugin.xml", "/versions.properties"})
  void packagedTextUsesRepositoryLineEndings(String path) throws IOException {
    try (var stream = getClass().getResourceAsStream(path)) {
      assertNotNull(stream, path);
      String resource = new String(stream.readAllBytes(), StandardCharsets.UTF_8);
      assertTrue(resource.endsWith("\n"), path);
      assertFalse(resource.contains("\r"), path);
    }
  }
}
