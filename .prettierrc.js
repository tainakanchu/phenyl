module.exports = {
  // Prettier 3 changed the default from "es5" to "all". The code base was
  // formatted with the Prettier 2 default; keeping it avoids rewriting the
  // trailing commas of function parameters and arguments in ~70 more files.
  trailingComma: "es5",
};
