package com.delapsalanterna.pyxis.javaanalysis;

import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Path;
import java.util.Map;

/** Starts the workspace in a dedicated JVM, leaving bundle classes to Equinox. */
public final class Launcher {
  public static void main(String[] args) throws Exception {
    URL framework = URI.create(args[0]).toURL();
    System.setProperty("pyxis.vineflower", path(args[1]));
    String[] options = {"-configuration", path(args[2]), "-data", path(args[3]), "-nosplash"};
    try (var loader = new URLClassLoader(new URL[] {framework})) {
      Class<?> starter = loader.loadClass("org.eclipse.core.runtime.adaptor.EclipseStarter");
      starter
          .getMethod("setInitialProperties", Map.class)
          .invoke(
              null,
              Map.of(
                  "osgi.noShutdown",
                  "false",
                  "eclipse.application",
                  "com.delapsalanterna.pyxis.javaanalysis.engine"));
      starter.getMethod("run", String[].class, Runnable.class).invoke(null, options, null);
    }
  }

  private static String path(String uri) {
    return Path.of(URI.create(uri)).toString();
  }
}
