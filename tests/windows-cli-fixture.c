/* Native stand-in for the official CLI in Windows pipe-lifecycle tests. A .NET
   fixture cannot be used: the CLR keeps an extra reference to its own stdout, so
   closing it never produces EOF. agy is a native binary and has no such reference.
   Usage: fixture stdin|stdout <holdMs> */
#include <windows.h>
#include <stdlib.h>
#include <string.h>
static void put(const char *s) { DWORD w; WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), s, (DWORD)strlen(s), &w, NULL); }
int main(int argc, char **argv) {
  if (argc < 3) return 2;
  put("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ready\":true}}\n");
  if (!strcmp(argv[1], "stdin")) {
    CloseHandle(GetStdHandle(STD_INPUT_HANDLE));
    Sleep(300); /* the transport writes into the closed pipe meanwhile */
    put("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"final\":true}}");
    CloseHandle(GetStdHandle(STD_OUTPUT_HANDLE));
  } else {
    CloseHandle(GetStdHandle(STD_OUTPUT_HANDLE));
  }
  Sleep(atoi(argv[2])); /* stay alive: closure must be detected before exit */
  return 0;
}
