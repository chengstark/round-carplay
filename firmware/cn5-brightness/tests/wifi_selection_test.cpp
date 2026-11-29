#include "wifi_selection.h"
#include <cassert>
#include <iostream>
int main() {
  using namespace cn5;
  // Asynchronous disconnect must not make the next join look already complete.
  assert(!disconnectSettled(0,true));assert(!disconnectSettled(100,false));
  assert(!disconnectSettled(150,true));assert(disconnectSettled(150,false));
  assert(disconnectSettled(1500,true));
  // Missing/temporarily unavailable APs recover promptly; bad authentication
  // still gives the home network a sustained recovery window.
  assert(chooseNetwork(true,true,true,3000,0,retryDeadline(1000,false))==1);
  assert(chooseNetwork(true,true,true,3000,0,retryDeadline(1000,true))==0);
  // The garage router remains visible when the Pi switches to its hotspot.
  assert(chooseNetwork(true,true,true,100,0,0)==1);
  assert(chooseNetwork(true,false,true,100,0,0)==0);
  assert(chooseNetwork(false,true,false,100,0,0)==-1);
  assert(chooseNetwork(false,false,true,100,0,0)==-1);
  // Failed hotspot authentication permits home-network recovery and later retry.
  assert(chooseNetwork(true,true,true,100,0,30100)==0);
  assert(chooseNetwork(true,true,true,30100,0,30100)==1);
  assert(chooseNetwork(false,true,true,100,0,30100)==-1);
  assert(!due(0xfffffff0,0x20)); assert(due(0x20,0x20));
  assert(due(0xfffffff0,0));
  assert(mayScan(true,false,true,false,false));
  assert(!mayScan(true,true,true,false,false));
  assert(!mayScan(true,false,true,true,false));
  assert(!mayScan(false,false,true,false,true));
  assert(validNetwork("clock-test",11,"abcdefgh",9));
  assert(validNetwork("home",5,"",1));
  assert(!validNetwork("",1,"abcdefgh",9));
  assert(!validNetwork("clock-test",11,"short",6));
  assert(!validNetwork("clock-test",11,"abcdefgh",8));
  assert(!validNetwork("bad\nssid",9,"abcdefgh",9));
  char key[65]; memset(key,'a',64);key[64]=0;
  assert(validNetwork("clock-test",11,key,sizeof(key)));
  key[0]='z';assert(!validNetwork("clock-test",11,key,sizeof(key)));
  std::cout << "Wi-Fi selection, fallback, retry, arming and credential checks passed\n";
}
