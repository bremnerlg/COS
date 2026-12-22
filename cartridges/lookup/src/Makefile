# Builds lkbuild (index builder), lookupd (daemon) and lkdump (extraction check) into ../bin (on Windows CMakeLists.txt does)
CXX      ?= g++
CXXFLAGS ?= -O3 -march=native -std=c++17 -Wall -Wextra
BIN       = ../bin

all: $(BIN)/lkbuild $(BIN)/lkdump $(BIN)/lookupd $(BIN)/lkbooks

$(BIN)/lkbuild: lkbuild.cpp text.h zimraw.h platform.h
	@mkdir -p $(BIN)
	$(CXX) $(CXXFLAGS) lkbuild.cpp -o $@ -lzstd -lpthread

$(BIN)/lkdump: lkdump.cpp text.h platform.h
	@mkdir -p $(BIN)
	$(CXX) $(CXXFLAGS) lkdump.cpp -o $@ -lzim

$(BIN)/lkbooks: lkbooks.cpp books.h words.h text.h platform.h
	@mkdir -p $(BIN)
	$(CXX) $(CXXFLAGS) lkbooks.cpp -o $@ -lxapian

$(BIN)/lookupd: lookupd.cpp books.h words.h text.h pagecache.h zimraw.h platform.h
	@mkdir -p $(BIN)
	$(CXX) $(CXXFLAGS) lookupd.cpp -o $@ -lzim -lxapian -lpthread

clean:
	rm -f $(BIN)/lkbuild $(BIN)/lkdump $(BIN)/lookupd $(BIN)/lkbooks

.PHONY: all clean
