Installing and updating Wingman now downloads a much smaller set of
dependencies: about half as many files, without the files Wingman never
loads. This helps on networks that unpack and scan a download before
letting it through, where the install could stop with "The update server
sent nothing for 30 seconds."
